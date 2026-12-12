/** Compatibility entry point; new composition imports its owning module directly. */

export {
	getBuiltInSubagentTools,
	type SubagentToolDeps,
} from "../features/delegation/default-tools.ts";
export { getBuiltInTools } from "./builtin-coding-tools.ts";
