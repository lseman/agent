import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { Tool } from "../../engine/index.ts";
import type { McpServerRegistry } from "../../features/mcp/mcp-server-registry.ts";

interface McpToolDiscoveryDependencies {
	cwd: string;
	registry: () => Pick<McpServerRegistry, "load" | "close">;
	toolNames: () => string[];
	addTool: (tool: Tool) => void;
	contextChanged: () => void;
	emit: (event: RuntimeEvent) => void;
	isDisposed: () => boolean;
}

/** Owns one-shot MCP discovery, publication, and its shutdown boundary. */
export class McpToolDiscovery {
	loaded = false;
	serverCount = 0;
	errors: string[] = [];
	context = "";
	private pending?: Promise<void>;
	private settled = false;
	private closed = false;
	private closing?: Promise<void>;
	constructor(private readonly deps: McpToolDiscoveryDependencies) {}

	get loading(): boolean {
		return (
			!this.closed && !this.deps.isDisposed() && !!this.pending && !this.settled
		);
	}

	get attempted(): boolean {
		return this.pending !== undefined;
	}

	load(): Promise<void> {
		if (
			this.closed ||
			this.deps.isDisposed() ||
			this.loaded ||
			process.env.LOGICIAN_MCP === "0"
		)
			return Promise.resolve();
		this.pending ??= this.discover().finally(() => {
			this.settled = true;
		});
		return this.pending;
	}

	private async discover(): Promise<void> {
		const result = await this.deps
			.registry()
			.load(this.deps.cwd, this.deps.toolNames());
		if (this.closed || this.deps.isDisposed()) return;
		this.serverCount = result.servers;
		this.errors = result.errors;
		this.context = result.errors.length
			? `<mcp-status>\n${result.errors.length} MCP server(s) failed to load:\n${result.errors.map(error => `- ${error}`).join("\n")}\nTools from these servers are unavailable this session.\n</mcp-status>`
			: "";
		if (result.tools.length || this.context) {
			const existing = new Set(this.deps.toolNames());
			if (this.closed || this.deps.isDisposed()) return;
			for (const tool of result.tools) {
				if (!existing.has(tool.name)) {
					this.deps.addTool(tool);
					existing.add(tool.name);
					if (this.closed || this.deps.isDisposed()) return;
				}
			}
			this.deps.contextChanged();
			if (this.closed || this.deps.isDisposed()) return;
		}
		this.loaded = true;
		this.deps.emit({
			type: "notice",
			level: this.errors.length ? "warn" : "info",
			label: "MCP",
			text: `Loaded ${this.serverCount} server(s).`,
		});
	}

	close(): Promise<void> {
		this.closed = true;
		this.closing ??= Promise.resolve().then(() => this.deps.registry().close());
		return this.closing;
	}
}
