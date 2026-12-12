import type { Tool } from "../../engine/index.ts";

/** Tracks actual tool entries and enforces one budget across delegated attempts. */
export class DelegatedToolBudget {
	private total = 0;
	private readonly byName = new Map<string, number>();
	private readonly limits: Map<string, number>;
	private readonly maximum: number | undefined;
	private violation: string | undefined;

	constructor(
		options: {
			maxToolCalls?: number;
			toolLimits?: Record<string, number>;
		} = {},
	) {
		this.maximum = options.maxToolCalls;
		this.limits = new Map(Object.entries(options.toolLimits ?? {}));
		for (const limit of [this.maximum, ...this.limits.values()])
			if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
				throw new Error("Delegated tool limits must be positive safe integers");
	}

	wrap(tools: readonly Tool[]): Tool[] {
		return tools.map(tool => ({
			...tool,
			execute: async (args, context) => {
				const nextTotal = this.total + 1;
				const nextForTool = (this.byName.get(tool.name) ?? 0) + 1;
				const limit = this.limits.get(tool.name);
				const violation =
					this.maximum !== undefined && nextTotal > this.maximum
						? `Delegated task exceeded its ${this.maximum}-call tool budget.`
						: limit !== undefined && nextForTool > limit
							? `Tool "${tool.name}" exceeded its delegated-task limit of ${limit}.`
							: undefined;
				if (violation) {
					this.violation = violation;
					throw new Error(violation);
				}
				this.total = nextTotal;
				this.byName.set(tool.name, nextForTool);
				return tool.execute(args, context);
			},
		}));
	}

	snapshot() {
		return {
			toolCalls: this.total,
			toolCallsByName: Object.fromEntries(this.byName),
			violation: this.violation,
		};
	}
}
