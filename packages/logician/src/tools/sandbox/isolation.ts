import path from "node:path";
import { getShellEnv } from "../../utilities/shell.ts";

export type SandboxProfile = "none" | "code" | "full";

export function assertSandboxProfile(
	profile: unknown,
): asserts profile is SandboxProfile {
	if (
		typeof profile !== "string" ||
		!["none", "code", "full"].includes(profile)
	)
		throw new Error("Invalid sandbox profile");
}

// ── Bwrap command builder ──────────────────────────────────────────────────────

export function buildBwrapCommand(
	command: string,
	profile: SandboxProfile,
	cwd: string,
	_sandboxTmpdir: string,
): string[] {
	assertSandboxProfile(profile);
	const cmd: string[] = [];

	// Namespace isolation (FULL profile)
	if (profile === "full") {
		cmd.push("--unshare-all");
	} else if (profile === "code") {
		// A shared PID namespace would let commands signal host processes.
		cmd.push("--unshare-net", "--unshare-pid");
	}

	// Session + no new privileges
	cmd.push("--new-session", "--die-with-parent");

	// Root filesystem — read-only bind of host
	cmd.push("--ro-bind", "/", "/");

	// Writable tmpfs
	cmd.push("--tmpfs", "/tmp");
	cmd.push("--tmpfs", "/var/tmp");

	// Read-only mounts do not stop connect() on Unix sockets, so hide the host
	// runtime directory holding D-Bus and container-daemon endpoints. NixOS
	// resolves its system profile through /run.
	cmd.push("--tmpfs", "/run");
	cmd.push("--ro-bind-try", "/run/current-system", "/run/current-system");

	// Minimal /dev (tmpfs-based, no host devices)
	cmd.push("--dev", "/dev");

	// Proc filesystem
	cmd.push("--proc", "/proc");

	// Synthetic home. Mount it at a dedicated path so workspaces living below
	// /home remain visible through the read-only root bind.
	cmd.push("--dir", "/tmp/logician-home");
	cmd.push("--bind", path.join(_sandboxTmpdir, "home"), "/tmp/logician-home");
	cmd.push("--setenv", "HOME", "/tmp/logician-home");

	// Keep workspaces under /tmp visible after mounting private temporary files.
	cmd.push("--ro-bind", cwd, cwd);
	cmd.push("--chdir", cwd);

	// Unmount IPC
	cmd.push("--unshare-ipc");

	// Execute
	cmd.push("--");
	cmd.push("bash", "-c", command);

	return cmd;
}

export function sandboxEnvironment(cwd: string): NodeJS.ProcessEnv {
	const source = getShellEnv(cwd);
	return Object.fromEntries(
		["PATH", "LANG", "LC_ALL", "TERM", "TZ", "TMPDIR"].flatMap(key =>
			source[key] === undefined ? [] : [[key, source[key]]],
		),
	);
}
