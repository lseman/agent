import {
	getMcpRegistryInstance,
	type McpServerRegistry,
} from "../features/mcp/mcp-server-registry.ts";
import { AgentProtocolHandler } from "./agent-protocol.ts";
import type { ArtifactSource } from "./artifact-manager.ts";
import { ConflictProtocolHandler } from "./conflict-protocol.ts";
import { IssueProtocolHandler } from "./issue-protocol.ts";
import { LocalProtocolHandler } from "./local-protocol.ts";
import { LogProtocolHandler } from "./log-protocol.ts";
import { McpProtocolHandler } from "./mcp-protocol.ts";
import { PrProtocolHandler } from "./pr-protocol.ts";
import { InternalUrlRouter } from "./router.ts";
import { RuleProtocolHandler } from "./rule-protocol.ts";
import { SkillProtocolHandler } from "./skill-protocol.ts";
import { SshProtocolHandler } from "./ssh-protocol.ts";

/** Fresh handler table per session; backend services retain their own lifecycles. */
export function createInternalUrlRouter(
	skills: Array<{ name: string; content: string; path: string }> = [],
	artifacts?: ArtifactSource,
	registry: () => McpServerRegistry | undefined = getMcpRegistryInstance,
): InternalUrlRouter {
	const router = new InternalUrlRouter();

	// Configure skill handler with available skills for promptDoc
	const skillHandler = new SkillProtocolHandler();
	skillHandler.skills = skills;

	for (const handler of [
		skillHandler,
		new LocalProtocolHandler(artifacts),
		new McpProtocolHandler(registry),
		new AgentProtocolHandler(),
		new LogProtocolHandler(),
		new SshProtocolHandler(),
		new ConflictProtocolHandler(),
		new IssueProtocolHandler(registry),
		new PrProtocolHandler(registry),
		new RuleProtocolHandler(),
	])
		router.register(handler);
	return router;
}
