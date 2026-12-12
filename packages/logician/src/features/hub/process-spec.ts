type RestartPolicy = "no" | "on-failure" | "always";

interface ReadinessSpec {
	/** Regex pattern matched against process output. */
	log?: string;
	/** TCP port that must accept connections. */
	port?: number;
	/** Host for port check (default: 127.0.0.1). */
	host?: string;
	/** Seconds to wait for readiness (default: 30). */
	timeout?: number;
}

export interface HubProcessSpec {
	name: string;
	application: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	pty?: boolean;
	ready?: ReadinessSpec;
	restart?: RestartPolicy;
	persist?: boolean;
	detached?: boolean;
}

/** Validate launch inputs before replacing a process or opening files. */
export function validateHubProcessSpec(spec: HubProcessSpec): void {
	if (!spec || typeof spec !== "object")
		throw new Error("Process launch spec is required");
	if (
		typeof spec.name !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(spec.name)
	)
		throw new Error(
			"Process name must be 1–48 letters, digits, dots, underscores, or hyphens, starting with a letter or digit",
		);
	const string = (value: unknown) =>
		typeof value === "string" && value.length > 0 && !value.includes("\0");
	if (!string(spec.application))
		throw new Error(
			"Process application must be a non-empty executable name without NUL bytes",
		);
	if (
		spec.args !== undefined &&
		(!Array.isArray(spec.args) ||
			spec.args.some(arg => typeof arg !== "string" || arg.includes("\0")))
	)
		throw new Error("Process args must be strings without NUL bytes");
	if (spec.cwd !== undefined && !string(spec.cwd))
		throw new Error("Process cwd must be a non-empty path without NUL bytes");
	if (
		spec.env !== undefined &&
		(!spec.env ||
			typeof spec.env !== "object" ||
			Array.isArray(spec.env) ||
			Object.entries(spec.env).some(
				([key, value]) =>
					!key ||
					/[=\0]/.test(key) ||
					typeof value !== "string" ||
					value.includes("\0"),
			))
	)
		throw new Error(
			"Process env must map valid environment names to strings without NUL bytes",
		);
	for (const key of ["pty", "persist", "detached"] as const)
		if (spec[key] !== undefined && typeof spec[key] !== "boolean")
			throw new Error(`Process ${key} must be boolean`);
	if (spec.pty)
		throw new Error(
			"PTY allocation is unavailable; named processes currently use pipes",
		);
	if (spec.persist)
		throw new Error(
			"Persistent process restoration is unavailable; omit persist or use false",
		);
	if (spec.restart !== undefined && spec.restart !== "no")
		throw new Error(
			"Automatic restart policies are unavailable; use restart='no' and the explicit restart operation",
		);
	if (spec.ready !== undefined) {
		const ready = spec.ready;
		if (!ready || typeof ready !== "object" || Array.isArray(ready))
			throw new Error("Process readiness must be an object");
		if (ready.log !== undefined) {
			if (!string(ready.log))
				throw new Error("Readiness log must be a non-empty regex string");
			new RegExp(ready.log, "u");
		}
		if (
			ready.port !== undefined &&
			(!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535)
		)
			throw new Error("Readiness port must be an integer from 1 to 65535");
		if (ready.host !== undefined && !string(ready.host))
			throw new Error("Readiness host must be a non-empty string");
		if (
			ready.timeout !== undefined &&
			(!Number.isFinite(ready.timeout) ||
				ready.timeout <= 0 ||
				ready.timeout * 1000 > 2147483647)
		)
			throw new Error(
				"Readiness timeout must be positive and fit the timer range",
			);
	}
}
