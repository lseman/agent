import {
	resolveEffectiveAcceptance,
	validateAcceptanceInput,
	verifyAcceptanceCommands,
} from "../../engine/guards/acceptance-contract.ts";
import type {
	AcceptanceConfig,
	AcceptanceLedger,
	AgentEvent,
} from "../../engine/index.ts";

export interface DelegationContract {
	expectedOutput?: string;
	successCriteria?: string[];
	maxValidationRetries?: number;
}

/** Host-owned command checks, distinct from requirements written for the child. */
export class DelegatedAcceptance {
	readonly initialPrompt: string;
	readonly maxAttempts: number;
	private readonly resolved: ReturnType<typeof resolveEffectiveAcceptance>;
	private attempts = 0;
	private ledger: AcceptanceLedger | undefined;

	constructor(
		task: string,
		contract: DelegationContract,
		configured?: AcceptanceConfig,
	) {
		const retries = contract.maxValidationRetries ?? 2;
		if (!Number.isSafeInteger(retries) || retries < 0)
			throw new Error("Invalid delegated validation retry limit");
		if (configured) {
			const errors = validateAcceptanceInput(configured);
			if (errors.length)
				throw new Error(`Invalid delegated acceptance: ${errors.join("; ")}`);
		}
		const verify = configured?.verify?.map(check => ({ ...check })) ?? [];
		this.resolved = resolveEffectiveAcceptance({
			explicit: { ...configured, verify },
		});
		this.maxAttempts = verify.length ? retries + 1 : 1;
		this.ledger = verify.length ? undefined : { status: "not-required" };
		const requirements = [
			...(configured?.criteria ?? []).map(item =>
				typeof item === "string" ? item : item.must,
			),
			...(contract.expectedOutput
				? [`Expected output: ${contract.expectedOutput}`]
				: []),
			...(contract.successCriteria ?? []),
		];
		this.initialPrompt = requirements.length
			? `${task}\n\nResult requirements:\n${requirements.map(item => `- ${item}`).join("\n")}`
			: task;
	}

	async verify(options: {
		cwd?: string | undefined;
		signal?: AbortSignal | undefined;
		emit: (event: AgentEvent) => void;
	}): Promise<boolean> {
		if (!this.resolved.verify.length) return true;
		if (options.signal?.aborted) return false;
		options.emit({
			type: "acceptance_start",
			level: "verified",
			criteriaCount: this.resolved.criteria.length,
		});
		const results = await verifyAcceptanceCommands(this.resolved, options);
		this.attempts++;
		for (const result of results)
			options.emit({ type: "acceptance_verify", ...result });
		const passed =
			!options.signal?.aborted &&
			results.every(result => result.result === "passed");
		this.ledger = {
			status: passed ? "passed" : "failed",
			verification: results.map(result => ({ ...result })),
		};
		options.emit({
			type: "acceptance_complete",
			status: passed ? "passed" : "failed",
		});
		return passed;
	}

	repairPrompt(): string {
		const evidence =
			this.ledger?.verification
				?.map(
					result =>
						`${result.result}: ${result.command}\n${result.summary ?? ""}`,
				)
				.join("\n") ?? "";
		return `${this.initialPrompt}\n\nHost verification failed. Correct the underlying issue and verify your changes.\n${evidence}`;
	}

	snapshot() {
		return {
			validationAttempts: this.attempts,
			acceptance: this.ledger
				? {
						...this.ledger,
						...(this.ledger.verification
							? {
									verification: this.ledger.verification.map(result => ({
										...result,
									})),
								}
							: {}),
					}
				: undefined,
		};
	}
}
