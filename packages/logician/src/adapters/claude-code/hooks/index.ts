// Public interface; implementations are grouped by responsibility.

export {
	childDirNames,
	copyDir,
	findPluginManifest,
	gitHead,
	isDir,
	markdownNames,
	normalizeInstall,
	nowIso,
	readJson,
	resolvePluginsDir,
	sanitize,
} from "../plugins/files.ts";
export { loadPluginHooks, parseHooksDict } from "./definitions.ts";
export { executeLoadedHook } from "./execution.ts";
export { runShellCommand } from "./process.ts";
export {
	buildHookInput,
	emptyHookResult,
	matcherMatches,
	mergeHookResult,
	parseHookEventType,
	parseHookResponse,
	withHookMetadata,
} from "./protocol.ts";
export type {
	HookCommand,
	HookContextMessage,
	HookDefinition,
	HookEvaluation,
	HookEvaluator,
	HookEventType,
	HookExecutionOptions,
	HookExecutionResult,
	LoadedHook,
} from "./types.ts";
