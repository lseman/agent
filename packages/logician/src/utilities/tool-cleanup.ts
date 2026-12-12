import type { Tool } from "../engine/index.ts";

/** Keep a cooperative tool's owned work inside the registry cancellation scope. */
export function withToolCleanup(tool: Tool): Tool {
	return {
		...tool,
		execute(args, ctx) {
			const pending = Promise.resolve().then(() => tool.execute(args, ctx));
			ctx.onCleanup?.(() =>
				pending.then(
					() => {},
					() => {},
				),
			);
			return pending;
		},
	};
}
