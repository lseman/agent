/** Fixed runtime capabilities, constructed without starting background work. */
import type { RuntimeEvent } from "../engine/contracts/events.ts";
import { ExtensionRegistry } from "../features/extensions/extensions.ts";
import { InteractionGateway } from "../features/interactions/interaction-gateway.ts";
import { LspClientPool } from "../features/lsp/lsp-client-pool.ts";
import { RepositoryMap } from "../features/repository-map/repository-map.ts";
import type { AgentBridgeOptions } from "./types.ts";

export interface RuntimeContext {
	readonly repositoryMap: RepositoryMap | undefined;
	readonly lsp: LspClientPool;
	readonly extensions: ExtensionRegistry;
	readonly interactions: InteractionGateway;
}

interface RuntimeContextOptions {
	opts: AgentBridgeOptions;
	cwd: string;
	sessionId: string;
	projectTrusted: boolean;
	emit: (event: RuntimeEvent) => void;
}

export function createRuntimeContext({
	opts,
	cwd,
	sessionId,
	projectTrusted,
	emit,
}: RuntimeContextOptions): RuntimeContext {
	const serverOverrides = opts.lsp?.serverOverrides;
	return {
		repositoryMap:
			opts.repositoryMap?.enabled !== false
				? new RepositoryMap(cwd, { maxTokens: opts.repositoryMap?.maxTokens })
				: undefined,
		lsp: new LspClientPool(cwd, {
			timeoutMs: opts.lsp?.timeoutMs ?? 2_000,
			servers:
				serverOverrides && Object.keys(serverOverrides).length > 0
					? serverOverrides
					: undefined,
		}),
		extensions: new ExtensionRegistry({
			sessionId,
			cwd,
			extensionDirs: opts.extensions?.dirs,
			projectTrusted,
			notify: (text, level = "info") =>
				emit({
					type: "notice",
					label: "Extension",
					text,
					level: level === "warning" ? "warn" : level,
				}),
		}),
		interactions: new InteractionGateway({
			mode: opts.permissions?.mode ?? "acceptEdits",
			interactive: opts.interactive,
			rules: opts.permissions?.rules,
			emit,
		}),
	};
}
