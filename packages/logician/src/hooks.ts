/** Supported public surface for native hooks and compatibility factories. */

export { hookCompatibility } from "./adapters/hooks/config.ts";
export { adaptPiHooks, type PiHookAPI } from "./adapters/hooks/pi.ts";
export type { AgentHooks } from "./engine/contracts/messages.ts";
export type {
	ExtensionAPI,
	ExtensionEventMap,
	ExtensionHookOptions,
	ExtensionResultMap,
	ToolCallDecision,
	ToolCallEvent,
	ToolHookInputs,
	ToolResultEvent,
	ToolResultPatch,
} from "./engine/extensions/types.ts";
export {
	HookBus,
	type HookRegistration,
	type PolicyModule,
} from "./engine/hooks/bus.ts";
export {
	type HookFailurePolicy,
	HookPolicyError,
} from "./engine/hooks/diagnostics.ts";
