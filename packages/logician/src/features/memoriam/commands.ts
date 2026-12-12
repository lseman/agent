import type { RegisteredCommand } from "../../engine/index.ts";
import type { MemoriamGateway } from "./memoriam-gateway.ts";

type CommandContext = Parameters<RegisteredCommand["handler"]>[1];
interface MemoriamObservation {
	id: string;
	type: string;
	title?: string;
	narrative?: string;
	importance?: number;
	timestamp?: string;
}
function compactObservationLine(
	observation: MemoriamObservation,
	index: number,
): string {
	const title =
		observation.title || observation.narrative?.slice(0, 100) || "No title";
	return `#${index + 1} · ${observation.id} · importance ${observation.importance ?? 0}/10 · ${observation.type} · ${(observation.timestamp ?? "").slice(0, 19)} · ${title.replace(/\s+/g, " ")}`;
}

export function createMemoryCommands(
	gateway: MemoriamGateway,
): RegisteredCommand[] {
	const handlers = {
		memory: async (raw: string, context: CommandContext) => {
			const args = raw ?? "";
			const trimmed = args.trim();
			const sessionId = context.sessionId;
			const notSupported = (feature: string) =>
				`${feature} is not supported on the memoriam-py backend yet.`;
			if (!trimmed) {
				try {
					const stats = (await gateway.workerStats()) as Record<
						string,
						unknown
					>;
					const lines = Object.entries(stats).map(
						([k, v]) => `${k}: ${String(v)}`,
					);
					return [
						"Memoriam: on",
						...lines,
						"",
						"Subcommands: list [type] [n] | search <q> [n] | obs <q> [n] | forget <id> | consolidate [sid] | context <sid> [budget] | clean",
					].join("\n");
				} catch (error) {
					return `Memoriam stats unavailable: ${(error as Error).message}`;
				}
			}
			const [rawSub, ...rest] = trimmed.split(/\s+/);
			const sub = rawSub.toLowerCase();
			const subArgs = rest.join(" ");
			try {
				switch (sub) {
					case "list": {
						const parts = subArgs.split(/\s+/).filter(Boolean);
						const type =
							parts[0] && !/^\d+$/.test(parts[0]) ? parts[0] : undefined;
						const limitRaw = type ? parts[1] : parts[0];
						const limit = limitRaw ? Math.min(Number(limitRaw), 100) : 20;
						const memories = await gateway.listMemories(
							type ? { type, limit } : { limit },
						);
						if (!memories.length) return "No memories found.";
						const items = memories
							.slice(0, limit)
							.map(
								m =>
									`[${m.strength ?? "?"}/10] ${m.type} | ${String(m.createdAt ?? "").slice(0, 10)}\n${String(m.content ?? "").slice(0, 200)}`,
							);
						return `Showing ${items.length} of ${memories.length} memories:\n\n${items.join("\n\n---\n\n")}`;
					}
					case "search": {
						const parts = subArgs.split(/\s+/);
						const query = parts[0] || "";
						const limit = parts[1] ? Math.min(Number(parts[1]), 100) : 10;
						if (!query) return "Usage: /memory search <query> [limit]";
						const result = await gateway.recall(
							{ search: query, limit },
							"markdown",
						);
						return result || `No memories found matching "${query}"`;
					}
					case "obs":
					case "observations": {
						const parts = subArgs.split(/\s+/);
						const query = parts[0] || "";
						const limit = parts[1] ? Math.min(Number(parts[1]), 100) : 20;
						if (!query) return "Usage: /memory obs <query> [limit]";
						const results = (await gateway.searchObservations(
							query,
							limit,
						)) as Array<Record<string, unknown>>;
						if (!results.length)
							return `No observations found matching "${query}"`;
						const items = results
							.slice(0, limit)
							.map(
								(r, index) =>
									`#${index + 1} · ${String(r.id ?? "").slice(0, 12)}… · ${r.type ?? ""}\n${r.title ?? ""}\n${String(r.content ?? r.narrative ?? "").slice(0, 300)}`,
							);
						return `Found ${items.length} observations:\n\n${items.join("\n\n---\n\n")}`;
					}
					case "forget": {
						if (!subArgs) return "Usage: /memory forget <id>";
						const deleted = await gateway.removeMemory(subArgs);
						return deleted
							? `Memory ${subArgs} deleted.`
							: `Memory ${subArgs} not found.`;
					}
					case "clean": {
						const removed = await gateway.clearObservations();
						return removed
							? `Removed ${removed} observations.`
							: "No observations to remove.";
					}
					case "consolidate": {
						const target = subArgs.trim() || sessionId;
						if (!target) return "No active memory session for this folder.";
						const memories = await gateway.consolidate(target);
						if (!memories.length)
							return `No unconsolidated high-signal observations for session ${target.slice(0, 12)}.`;
						return `Consolidated ${memories.length} memories:\n${memories
							.map(m => `[${m.strength ?? "?"}/10] ${m.title ?? ""}`)
							.join("\n")}`;
					}
					case "context": {
						const parts = subArgs.split(/\s+/).filter(Boolean);
						const target = parts[0] || sessionId;
						if (!target) return "Usage: /memory context <session-id> [budget]";
						const budget = parts[1] ? Number(parts[1]) : 4000;
						const context = await gateway.getContext(target, "recent", budget);
						return context || `No context for session ${target}.`;
					}
					case "ws":
						return notSupported("Workspace switching");
					case "stats":
						return notSupported("Per-workspace stats");
					case "tiers":
					case "tier":
					case "auto-tier":
						return notSupported("Working-memory tiers");
					case "retention":
					case "scores":
						return notSupported("Retention scoring");
					default:
						return `Unknown memory subcommand: ${sub}.\n\nUsage:\n  /memory                         Show memoriam worker stats\n  /memory list [type] [limit]     List memories\n  /memory search <query> [n]      Search memories\n  /memory obs <query> [n]         Search observations\n  /memory forget <id>             Delete memory\n  /memory clean                   Remove all observations\n  /memory consolidate [sid]       Consolidate a session\n  /memory context <sid> [budget]  Get context for a session`;
				}
			} catch (error) {
				return `Memoriam error: ${(error as Error).message}`;
			}
		},
		obs: async (raw: string, context: CommandContext) => {
			const args = raw ?? "";
			const trimmed = args.trim();
			const sessionId = context.sessionId;
			const notSupported = (feature: string) =>
				`${feature} is not supported on the memoriam-py backend yet.`;
			if (!trimmed) {
				return [
					"Observations (memoriam-py)",
					"",
					"Subcommands: list [n] | search <q> [n] | clean",
				].join("\n");
			}
			const [rawSub, ...rest] = trimmed.split(/\s+/);
			const sub = rawSub.toLowerCase();
			const subArgs = rest.join(" ");
			try {
				switch (sub) {
					case "list": {
						if (!sessionId) return "No active session.";
						const parts = subArgs ? subArgs.split(/\s+/) : [];
						const limitRaw = parts.find(p => /^\d+$/.test(p));
						const limit = limitRaw
							? Math.min(Math.max(Number(limitRaw), 1), 100)
							: 50;
						const allObs = (await gateway.listObservations(
							sessionId,
							limit,
						)) as MemoriamObservation[];
						if (!allObs.length) return "No observations found.";
						return `Observations for session ${sessionId.slice(0, 12)} (${allObs.length} recent):\n${allObs
							.map(compactObservationLine)
							.join("\n")}`;
					}
					case "search":
					case "find": {
						const parts = subArgs.split(/\s+/);
						const query = parts[0] || "";
						const limit = parts[1] ? Math.min(Number(parts[1]), 100) : 30;
						if (!query) return "Usage: /obs search <query> [limit]";
						const results = (await gateway.searchObservations(
							query,
							limit,
						)) as Array<Record<string, unknown>>;
						if (!results.length)
							return `No observations found matching "${query}"`;
						const items = results
							.slice(0, limit)
							.map(
								(r, index) =>
									`#${index + 1} · ${String(r.id ?? "").slice(0, 12)}… · ${r.type ?? ""}\n${r.title ?? ""}\n${String(r.content ?? r.narrative ?? "").slice(0, 300)}`,
							);
						return `Found ${items.length} observations:\n\n${items.join("\n\n---\n\n")}`;
					}
					case "clean": {
						const removed = await gateway.clearObservations();
						return removed
							? `Removed ${removed} observations.`
							: "No observations to remove.";
					}
					case "stats":
						return notSupported("Observation statistics");
					case "sessions":
						return notSupported("Per-session observation listing");
					case "by-session":
					case "session":
						return notSupported("Cross-workspace session lookup");
					default:
						return `Unknown obs subcommand: ${sub}.\n\nUsage:\n  /obs                           Show observation summary\n  /obs list [n]                  List observations for the current session\n  /obs search <query> [n]        Search observations\n  /obs clean                     Remove all observations`;
				}
			} catch (error) {
				return `Memoriam error: ${(error as Error).message}`;
			}
		},
	};
	return [
		{
			name: "memory",
			description: "Inspect, search, and manage durable memories",
			usage: "/memory [list|search|obs|forget|consolidate|context|clean]",
			acceptsArgs: true,
			handler: handlers.memory,
		},
		{
			name: "obs",
			description: "Inspect or search memory observations",
			usage: "/obs [list|search|clean]",
			acceptsArgs: true,
			handler: handlers.obs,
		},
	];
}
