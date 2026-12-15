import type { RuntimeClient } from "../../../../application/index.ts";
import type { Transcript } from "../../../../persistence/index.ts";
import type { InputBar } from "../../../input/input-bar.ts";
import type { FileMentionPopup } from "../../../overlays/file-mention-popup.ts";
import type { InferenceModeSelector } from "../../../overlays/inference-mode-selector.ts";
import type { McpManagerOverlay } from "../../../overlays/mcp-manager.ts";
import type { ModelSelectorOverlay } from "../../../overlays/model-selector.ts";
import type { PluginManagerOverlay } from "../../../overlays/plugin-manager.ts";
import type { QueueManagerOverlay } from "../../../overlays/queue-manager.ts";
import type { SessionTreeOverlay } from "../../../overlays/session-tree.ts";
import type { SettingsSelectorOverlay } from "../../../overlays/settings-overlay.ts";
import type { SkillPopup } from "../../../overlays/skill-popup.ts";
import type { ThemeSelectorOverlay } from "../../../overlays/theme-selector.ts";
import type { ThinkingLevelSelectorOverlay } from "../../../overlays/thinking-level-selector.ts";
import type { UrlPopup } from "../../../overlays/url-popup.ts";
import type { TranscriptDisplay } from "../../../rendering/transcript/display.ts";
import type { StatusBar } from "../../../status/status-bar.ts";
import type { TuiHandle } from "../../../terminal/core.ts";
import type { InferenceMode } from "../../inference-settings.ts";

type NotifyFn = (
	message: string,
	level?: "info" | "success" | "warning" | "error",
) => void;

export interface OverlayHandlersCtx {
	tui: TuiHandle;
	bridge: Pick<
		RuntimeClient,
		| "setPermissionMode"
		| "getPermissionMode"
		| "clearQueue"
		| "completeInternalUrl"
		| "dropQueuedMessage"
		| "getFollowUpMessages"
		| "getMcpSnapshot"
		| "getNextTurnMessages"
		| "getPluginSnapshot"
		| "getSettingsData"
		| "getSkills"
		| "getSteeringMessages"
		| "models"
		| "restoreHistory"
		| "setMcpServerEnabled"
		| "setPluginEnabled"
		| "updateSettings"
	>;
	transcript: Transcript;
	transcriptDisplay: TranscriptDisplay;
	statusPanel: StatusBar;
	inputBar: InputBar;
	notify: NotifyFn;
	pluginManager: PluginManagerOverlay;
	mcpManager: McpManagerOverlay;
	queueManager: QueueManagerOverlay;
	sessionTree: SessionTreeOverlay;
	fileMentionPopup: FileMentionPopup;
	skillPopup: SkillPopup;
	urlPopup: UrlPopup;
	urlCompletionSchemes: string[];
	fileMentionListedCwd: string | null;
	fileMentionListing: Promise<string[]> | null;
	modelSelector: InstanceType<typeof ModelSelectorOverlay>;
	inferenceModeSelector: InstanceType<typeof InferenceModeSelector>;
	themeSelector: InstanceType<typeof ThemeSelectorOverlay>;
	settingsSelector: SettingsSelectorOverlay;
	thinkingLevelSelector: InstanceType<typeof ThinkingLevelSelectorOverlay>;
	sessionService: import("../../../../persistence/index.ts").TuiSessionService;
	thinkingLevel: string;
	inferenceMode: InferenceMode;
	workflowMode: "act" | "plan";
	planPhase: "idle" | "planning" | "awaiting_approval" | "executing";
	normalPermissionMode: "acceptAll" | "acceptEdits" | "ask";
}
