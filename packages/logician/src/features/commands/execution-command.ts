export type ExecutionMode = "autonomous" | "minimal";

/** Auto controls bounded continuation independently of permissions and sandboxing. */
export function executionCommand(
	args: string,
	current: ExecutionMode,
	maxIterations = 30,
): { profile?: ExecutionMode; text: string } {
	const action = args.trim().toLowerCase();
	if (
		!["", "status", "on", "off", "auto", "minimal", "toggle"].includes(action)
	)
		throw new Error("Usage: /auto [status|on|off|toggle]");
	const profile =
		action === "toggle"
			? current === "autonomous"
				? "minimal"
				: "autonomous"
			: ["on", "auto"].includes(action)
				? "autonomous"
				: ["off", "minimal"].includes(action)
					? "minimal"
					: undefined;
	const mode = profile ?? current;
	return {
		profile,
		text: `Execution mode: ${mode === "autonomous" ? "Auto" : "Minimal"}. ${mode === "autonomous" ? "Built-in continuation and verification policies enabled (subject to their individual settings)" : "Built-in continuation and verification policies disabled"}.\nTurn limit: ${maxIterations} iterations. Permission and sandbox settings still apply.\nUse /goal <objective> for a saved goal across turns. Changes apply to the next submitted turn.`,
	};
}
