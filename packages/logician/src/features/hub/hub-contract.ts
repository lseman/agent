import type { Tool } from "../../engine/index.ts";

type HubDefinition = Pick<
	Tool,
	"description" | "promptSnippet" | "promptGuidelines" | "parameters"
>;

/** Derives advertised and enforced hub capabilities from the supplied adapters. */
export function createHubContract({
	processes: processEnabled,
	peers,
}: {
	processes: boolean;
	peers: boolean;
}) {
	if (!processEnabled && !peers)
		throw new Error("Hub requires a process manager or peer message bus");
	// Peer coordination ops only exist when a message peers is wired in.
	const processOps = [
		"start",
		"ps",
		"logs",
		"stop",
		"restart",
		"send",
		"wait",
		"describe",
	];
	const processOnlyOps = new Set(
		processOps.filter(op => op !== "send" && op !== "wait"),
	);
	const opEnum: string[] = processEnabled
		? peers
			? [...processOps, "jobs", "inbox"]
			: processOps
		: ["send", "wait", "jobs", "inbox"];

	// A single, unified prompt block describing both roles.
	const description = !processEnabled
		? "Coordinate with peer subagents. Named process operations are unavailable."
		: peers
			? "Manage named processes and coordinate with subagent peers. See op-specific parameters."
			: "Manage named processes. See op-specific parameters.";

	const promptSnippet = !processEnabled
		? "Coordinate with subagent peers (send, wait, jobs, inbox); no process access"
		: peers
			? "Manage named processes (start, ps, logs, stop, restart, send, wait, describe) " +
				"and subagent peers (send, wait, jobs, inbox)"
			: "Manage named processes (start, ps, logs, stop, restart, send, wait, describe)";

	const promptGuidelines: string[] = processEnabled
		? [
				"Use hub op='start' to launch with readiness detection",
				"Use hub op='ps' to list all processes",
				"Use hub op='logs' with cursor for log pagination",
				"Use hub op='stop' for graceful termination",
				"Use hub op='restart' to reuse the original launch spec",
				"Use hub op='send' with name/input to write to process stdin",
				"Use hub op='wait' with name for process readiness or exit",
				"Use hub op='describe' for full process state",
			]
		: [];
	if (peers) {
		promptGuidelines.push(
			"Use hub op='send' with to/body for peer messages, or op='wait' with handles for replies",
		);
		promptGuidelines.push(
			"Use hub op='jobs' to list registered subagents and their status",
		);
		promptGuidelines.push(
			"Use hub op='inbox' to drain messages addressed to this agent (including broadcasts)",
		);
	}

	const definition: HubDefinition = {
		description,
		promptSnippet,
		promptGuidelines,
		parameters: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: opEnum,
					description: "Operation to perform.",
				},
				// start
				name: {
					type: "string",
					description:
						"Stable process name (≤48 chars). Also the target process for " +
						"send/wait/describe.",
				},
				application: {
					type: "string",
					description: "Executable path (e.g. 'bun', 'python3').",
				},
				args: {
					type: "array",
					items: { type: "string" },
					description: "Command-line arguments.",
				},
				cwd: { type: "string", description: "Working directory." },
				pty: {
					type: "boolean",
					enum: [false],
					description: "Only false is supported; named processes use pipes.",
				},
				ready: {
					type: "string",
					description: 'JSON readiness spec: {"log":"pattern","port":3000}',
				},
				restart: {
					type: "string",
					enum: ["no"],
					description:
						"Automatic restarts are unavailable. Use the explicit restart operation.",
				},
				persist: {
					type: "boolean",
					enum: [false],
					description:
						"Only false is supported; persistent process restoration is unavailable.",
				},
				detached: { type: "boolean", description: "Survive broker shutdown." },
				// logs
				cursor: {
					type: "integer",
					minimum: 0,
					description: "Log cursor offset.",
				},
				lines: {
					type: "integer",
					minimum: 1,
					maximum: 1000,
					description: "Max lines to return.",
				},
				follow: {
					type: "boolean",
					description: "Wait for new output after cursor.",
				},
				// send
				input: {
					type: "string",
					description: "Text to send to process stdin.",
				},
				keys: {
					type: "array",
					items: { type: "string" },
					description: "Terminal keys: ENTER, TAB, CTRL_C, etc.",
				},
				signal: {
					type: "string",
					description:
						"Kill signal: SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGKILL.",
				},
				// peer send
				to: {
					type: "string",
					description: 'Recipient peer agent id, or "*" to broadcast.',
				},
				body: {
					type: "string",
					description: "Message content for peer send.",
				},
				meta: {
					type: "object",
					description: "Optional metadata (key-value pairs) for peer send.",
				},
				// peer wait
				handles: {
					type: "array",
					items: { type: "string" },
					description:
						"Peer agent ids to wait for replies addressed to this agent.",
				},
				timeout_ms: {
					type: "integer",
					minimum: 100,
					description: "Peer wait timeout in milliseconds (default: 30000).",
				},
				// wait (process)
				for: {
					type: "string",
					enum: ["ready", "exit"],
					description: "Process wait condition.",
				},
				pattern: {
					type: "string",
					description: "Pattern to match in output (process wait).",
				},
				timeout: {
					type: "integer",
					minimum: 1,
					description: "Seconds to wait (process wait).",
				},
				// env
				env: { type: "string", description: 'JSON env map: {"KEY":"value"}.' },
			},
			required: ["op"],
		} as const,
	};
	const processFields = new Set([
		"name",
		"application",
		"args",
		"cwd",
		"pty",
		"ready",
		"restart",
		"persist",
		"detached",
		"cursor",
		"lines",
		"follow",
		"input",
		"keys",
		"signal",
		"for",
		"pattern",
		"timeout",
		"env",
	]);
	const peerFields = new Set(["to", "body", "meta", "handles", "timeout_ms"]);
	const properties = definition.parameters.properties as Record<
		string,
		unknown
	>;
	definition.parameters = {
		...definition.parameters,
		properties: Object.fromEntries(
			Object.entries(properties).filter(
				([key]) =>
					key === "op" ||
					(processEnabled && processFields.has(key)) ||
					(peers && peerFields.has(key)),
			),
		),
	};
	return {
		definition,
		operations: opEnum,
		denial(args: Record<string, unknown>): string | undefined {
			const op = String(args.op);
			if (
				!processEnabled &&
				(processOnlyOps.has(op) ||
					((op === "send" || op === "wait") && args.name !== undefined))
			)
				return "Named process operations are unavailable to this agent.";
			if (
				!peers &&
				(["jobs", "inbox"].includes(op) ||
					((op === "send" || op === "wait") &&
						args.name === undefined &&
						(args.to !== undefined || args.handles !== undefined)))
			)
				return "Peer coordination is unavailable to this agent.";
			return undefined;
		},
	};
}
