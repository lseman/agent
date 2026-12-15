export interface RuntimeLifecycleDependencies {
	cancel: () => Promise<unknown>;
	resetTurns: () => void;
	dropSession: () => void;
	clearSession: () => void;
	resetIdentity: () => void;
	endPluginSession: (reason: string) => Promise<void>;
	resetPlugin: (options?: { clearResult?: boolean }) => void;
	refreshPluginContext: () => void;
	resetInjectedContext: () => void;
	resetDiscoveredResources: () => void;
	injectSkills: () => Promise<void>;
	injectPrompts: () => Promise<void>;
	reloadExtensions: () => Promise<void>;
	reportExtensionError: (error: unknown) => void;
	extensionsReady: () => Promise<unknown>;
	ensurePluginsStarted: () => Promise<void>;
	ensureSession: () => void;
	loadMcp: () => Promise<void>;
	reportMcpError: (error: unknown) => void;
	/** Ordered cleanup operations; every operation runs even if another fails. */
	closeResources: ReadonlyArray<() => void | Promise<void>>;
	resetActivity: () => void;
	publishUsage: () => void;
	emitTurnEnd: (turnId: string) => void;
}

/** Owns ordering and cleanup invariants for the runtime lifecycle. */
export class RuntimeLifecycle {
	private readonly dependencies: RuntimeLifecycleDependencies;
	private stopping?: Promise<void>;
	private generation = 0;
	private initialization?: Promise<boolean>;
	private transition?: Promise<void>;
	private transitioning = false;

	constructor(dependencies: RuntimeLifecycleDependencies) {
		this.dependencies = dependencies;
	}

	initialize(): Promise<boolean> {
		if (this.stopping) return Promise.resolve(false);
		if (this.transition) return this.transition.then(() => this.initialize());
		if (this.initialization) return this.initialization;
		const generation = this.generation;
		const pending = Promise.resolve().then(() => this.start(generation));
		this.initialization = pending;
		void pending.catch(() => {
			if (this.initialization === pending) this.initialization = undefined;
		});
		return pending;
	}

	private async start(generation: number): Promise<boolean> {
		if (generation !== this.generation || this.stopping) return false;
		await this.dependencies.extensionsReady();
		if (generation !== this.generation || this.stopping) return false;
		await this.dependencies.ensurePluginsStarted();
		if (generation !== this.generation || this.stopping) return false;
		this.dependencies.ensureSession();
		void this.dependencies
			.loadMcp()
			.catch(error => this.dependencies.reportMcpError(error));
		return true;
	}
	isTransitioning(): boolean {
		return !this.stopping && this.transitioning;
	}

	reload(): Promise<void> {
		if (this.stopping) return Promise.resolve();
		const generation = ++this.generation;
		this.initialization = undefined;
		return this.enqueue(() => this.performReload(generation));
	}

	private async performReload(generation: number): Promise<void> {
		if (generation !== this.generation || this.stopping) return;
		await this.dependencies.cancel();
		if (generation !== this.generation || this.stopping) return;
		this.dependencies.resetTurns();
		this.dependencies.dropSession();
		this.dependencies.resetIdentity();
		this.dependencies.resetDiscoveredResources();
		this.dependencies.resetPlugin({ clearResult: true });
		await this.dependencies.injectSkills();
		if (generation !== this.generation || this.stopping) return;
		await this.dependencies.injectPrompts();
		if (generation !== this.generation || this.stopping) return;
		await this.dependencies
			.reloadExtensions()
			.catch(error => this.dependencies.reportExtensionError(error));
		if (generation !== this.generation || this.stopping) return;
		await this.dependencies.loadMcp();
		if (generation !== this.generation || this.stopping) return;
		this.dependencies.emitTurnEnd("reload");
	}

	reset(): Promise<void> {
		if (this.stopping) return Promise.resolve();
		const generation = ++this.generation;
		this.initialization = undefined;
		return this.enqueue(async () => {
			if (generation !== this.generation || this.stopping) return;
			await this.dependencies.endPluginSession("reset");
			if (generation !== this.generation || this.stopping) return;
			this.dependencies.clearSession();
			this.dependencies.resetIdentity();
			this.dependencies.resetInjectedContext();
			this.dependencies.resetPlugin();
			this.dependencies.refreshPluginContext();
			this.dependencies.resetActivity();
			this.dependencies.publishUsage();
			this.dependencies.emitTurnEnd("reset");
		});
	}

	/** One owner serializes destructive transitions; startup joins this barrier. */
	private enqueue(operation: () => Promise<void>): Promise<void> {
		const pending = (this.transition ?? Promise.resolve())
			.catch(() => {})
			.then(operation);
		this.transition = pending;
		this.transitioning = true;
		void pending.then(
			() => {
				if (this.transition === pending) {
					this.transition = undefined;
					this.transitioning = false;
				}
			},
			() => {
				if (this.transition === pending) this.transitioning = false;
			},
		);
		return pending;
	}

	stop(): Promise<void> {
		if (!this.stopping) {
			this.generation++;
			this.stopping = Promise.resolve().then(() => this.shutdown());
		}
		return this.stopping;
	}

	private async shutdown(): Promise<void> {
		const failures: unknown[] = [];
		for (const operation of [
			() => this.dependencies.cancel(),
			() => this.dependencies.endPluginSession("shutdown"),
			...this.dependencies.closeResources,
			() => this.dependencies.resetTurns(),
		]) {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1)
			throw new AggregateError(failures, "Runtime shutdown failed");
	}
}
