/** Process-local hook inventory. Payload values and output text are never retained. */
export interface HookDiagnostic {
	id: string;
	source: string;
	event: string;
	order: number;
	matcher?: string | undefined;
	nativeId?: string;
	ecosystem?: string | undefined;
	failurePolicy: HookFailurePolicy;
	timeoutMs?: number | undefined;
	enabled: boolean;
	disabledReason?: string | undefined;
	last?:
		| {
				status: "completed" | "failed" | "timed_out" | "cancelled";
				durationMs: number;
				decision?: string | undefined;
				changedKeys?: string[] | undefined;
				contextChars?: number | undefined;
		  }
		| undefined;
}

export type HookFailurePolicy = "continue" | "block";

/**
 * Raised when a hook registered with failurePolicy "block" fails, so the
 * guarded action is refused instead of proceeding without the hook's verdict.
 */
export class HookPolicyError extends Error {
	constructor(
		readonly hookId: string,
		options: ErrorOptions,
	) {
		super(`Required hook ${hookId} failed; the action was blocked.`, options);
		this.name = "HookPolicyError";
	}
}

type HookTrace = Pick<
	HookDiagnostic,
	"id" | "source" | "event" | "failurePolicy"
> &
	NonNullable<HookDiagnostic["last"]> & { sequence: number; timestamp: number };
/**
 * Process-local hook inventory: registration, enable/disable, and a bounded
 * trace of recent runs. Holds metadata only, never payloads or output text.
 */
export class HookDiagnostics {
	private sequence = 0;
	private readonly history: HookTrace[] = [];
	trace(id?: string): HookTrace[] {
		return structuredClone(this.history.filter(item => !id || item.id === id));
	}
	get cursor(): number {
		return this.sequence;
	}

	private readonly entries = new Map<string, HookDiagnostic>();
	private readonly scopes = new Map<string, Set<string>>();

	register(
		entry: Omit<HookDiagnostic, "enabled"> & { enabled?: boolean },
		preserveOrder = false,
	): () => void {
		const previous = this.entries.get(entry.id);
		const current = {
			...entry,
			enabled: entry.enabled ?? previous?.enabled ?? true,
			last: previous?.last,
			order: preserveOrder ? (previous?.order ?? entry.order) : entry.order,
			disabledReason: preserveOrder
				? (previous?.disabledReason ?? entry.disabledReason)
				: entry.disabledReason,
		};
		this.entries.set(entry.id, current);
		return () => {
			if (this.entries.get(entry.id) === current) this.entries.delete(entry.id);
		};
	}

	synchronize(
		scope: string,
		entries: Array<Omit<HookDiagnostic, "enabled">>,
	): void {
		const previous = this.scopes.get(scope) ?? new Set<string>();
		const current = new Set(entries.map(entry => entry.id));
		this.scopes.set(scope, current);
		for (const id of previous) {
			if (
				!current.has(id) &&
				![...this.scopes.values()].some(ids => ids.has(id))
			)
				this.entries.delete(id);
		}
		for (const entry of entries) this.register(entry);
	}

	isEnabled(id: string): boolean {
		const entry = this.entries.get(id);
		return entry?.enabled !== false && !entry?.disabledReason;
	}
	setEnabled(id: string, enabled: boolean): void {
		const entry = this.entries.get(id);
		if (!entry) throw new Error(`Unknown hook: ${id}`);
		entry.enabled = enabled;
	}
	record(id: string, last: NonNullable<HookDiagnostic["last"]>): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		entry.last = last;
		const { source, event, failurePolicy } = entry;
		this.history.push({
			id,
			sequence: ++this.sequence,
			timestamp: Date.now(),
			source,
			event,
			failurePolicy,
			...structuredClone(last),
		});
		if (this.history.length > 100) this.history.shift();
	}
	list(): HookDiagnostic[] {
		return structuredClone(
			[...this.entries.values()].map(entry => ({
				...entry,
				enabled: this.isEnabled(entry.id),
			})),
		);
	}
}

export const hookDiagnostics = new HookDiagnostics();
