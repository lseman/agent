import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { AskUserContext } from "../../engine/index.ts";
import {
	type PermissionMode,
	PermissionPolicy,
	type PermissionRules,
} from "../../engine/tools/permissions.ts";

export type PermissionDecision = "allow" | "deny" | "always";

export interface InteractionManagerOptions {
	mode: PermissionMode;
	interactive?: boolean;
	rules?: PermissionRules;
	emit(event: RuntimeEvent): void;
}

/** Owns interactive requests and their pending resolver lifecycle. */
export class InteractionGateway {
	readonly permissions: PermissionPolicy;
	private readonly permissionResolvers = new Map<
		string,
		(decision: PermissionDecision, withdrawn?: boolean) => void
	>();
	private readonly questionResolvers = new Map<
		string,
		(answer: string) => void
	>();
	private questionSequence = 0;

	constructor(private readonly options: InteractionManagerOptions) {
		this.permissions = new PermissionPolicy({
			mode: options.mode,
			rules: options.rules,
		});
	}

	requestPermission(
		context: {
			toolName: string;
			toolCallId: string;
			args: Record<string, unknown>;
		},
		signal?: AbortSignal,
	): Promise<PermissionDecision> {
		if (signal?.aborted) return Promise.resolve("deny");
		if (this.options.interactive === false) {
			this.options.emit({
				type: "notice",
				level: "warn",
				label: "Permissions",
				text: `Denied ${context.toolName}: this headless runtime cannot request interactive approval. Configure an explicit permission rule or mode before running.`,
			});
			return Promise.resolve("deny");
		}
		return new Promise((resolve, reject) => {
			const id = context.toolCallId;
			// An overlapping ID cannot safely identify two independent approvals.
			if (this.permissionResolvers.has(id)) {
				resolve("deny");
				return;
			}
			let settled = false;
			const cleanup = () => {
				this.permissionResolvers.delete(id);
				signal?.removeEventListener("abort", abort);
			};
			const settle = (decision: PermissionDecision, withdrawn = false) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(decision);
				if (withdrawn)
					this.options.emit({ type: "permission_cancelled", toolCallId: id });
			};
			const abort = () => settle("deny", true);
			this.permissionResolvers.set(id, settle);
			signal?.addEventListener("abort", abort, { once: true });
			try {
				this.options.emit({ type: "permission_request", ...context });
			} catch (error) {
				settled = true;
				cleanup();
				reject(error);
			}
			if (signal?.aborted) abort();
		});
	}

	requestQuestion(
		context: AskUserContext,
		signal?: AbortSignal,
	): Promise<string> {
		if (signal?.aborted) return Promise.resolve("__dismissed__");
		if (this.options.interactive === false) {
			this.options.emit({
				type: "notice",
				level: "warn",
				label: "Question",
				text: "User input is unavailable in this headless runtime.",
			});
			return Promise.resolve("__dismissed__");
		}
		return new Promise((resolve, reject) => {
			const questionId = `question-${++this.questionSequence}`;
			const cleanup = () => {
				this.questionResolvers.delete(questionId);
				signal?.removeEventListener("abort", abort);
			};
			let settled = false;
			const settle = (answer: string) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(answer);
				if (answer === "__dismissed__")
					this.options.emit({ type: "question_cancelled", questionId });
			};
			const abort = () => settle("__dismissed__");
			this.questionResolvers.set(questionId, settle);
			signal?.addEventListener("abort", abort, { once: true });
			try {
				this.options.emit({
					type: "question_request",
					questionId,
					questions: context.questions,
				});
			} catch (error) {
				cleanup();
				reject(error);
			}
			if (signal?.aborted) abort();
		});
	}

	respondToPermission(id: string, decision: PermissionDecision): boolean {
		if (!["allow", "deny", "always"].includes(decision)) return false;
		const resolve = this.permissionResolvers.get(id);
		if (!resolve) return false;
		this.permissionResolvers.delete(id);
		resolve(decision);
		return true;
	}

	respondToQuestion(id: string, answer: string): boolean {
		const resolve = this.questionResolvers.get(id);
		if (!resolve) return false;
		this.questionResolvers.delete(id);
		resolve(answer);
		return true;
	}

	denyPending(): void {
		for (const [id, resolve] of this.permissionResolvers) {
			this.permissionResolvers.delete(id);
			resolve("deny", true);
		}
		for (const [id, resolve] of this.questionResolvers) {
			this.questionResolvers.delete(id);
			resolve("__dismissed__");
		}
	}

	setMode(mode: PermissionMode): void {
		this.permissions.setMode(mode);
		this.options.emit({
			type: "notice",
			level: "info",
			label: "Permissions",
			text: `mode: ${mode}`,
		});
	}

	get mode(): PermissionMode {
		return this.permissions.getMode();
	}
}
