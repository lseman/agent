const MCP_BASE_ENV_KEYS = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"SYSTEMROOT",
	"COMSPEC",
] as const;

/** Build a minimal child environment; credentials require explicit config. */
export function buildMcpProcessEnv(
	configured: Record<string, string> = {},
	parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of MCP_BASE_ENV_KEYS) {
		if (parent[key] !== undefined) env[key] = parent[key];
	}
	return { ...env, ...expandEnvMap(configured, parent) };
}

export function expandEnvMap(
	values: Record<string, string>,
	parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const expanded: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) {
		expanded[key] = value.replace(
			/\$\{([A-Z0-9_]+)\}/gi,
			(_, name: string) => parent[name] || "",
		);
	}
	return expanded;
}
