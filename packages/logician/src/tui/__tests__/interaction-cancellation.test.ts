import { expect, test } from "bun:test";
import {
	type BridgeEventHandlerCtx,
	handleEvent,
} from "../application/events.ts";
import { INITIAL_TURN_STATE, reduceTurnState } from "../state/turn-state.ts";

test("question cancellation closes only its own runtime popup", () => {
	let currentId = "new-question";
	let hidden = 0;
	let removed = 0;
	const noop = () => {};
	const ctx = {
		turnState: INITIAL_TURN_STATE,
		choicePopup: { getQuestionId: () => currentId, hide: () => hidden++ },
		workSurface: { setPhase: noop },
		statusPanel: { update: noop, startAnimation: noop, stopAnimation: noop },
		transcriptDisplay: { startAnimation: noop, stopAnimation: noop },
		tui: { requestRender: noop, removeOverlay: () => removed++ },
	} as unknown as BridgeEventHandlerCtx;
	const cancel = () =>
		handleEvent(
			ctx,
			{ type: "question_cancelled", questionId: "old-question" },
			noop,
		);
	cancel();
	expect(hidden).toBe(0);
	currentId = "old-question";
	cancel();
	expect(hidden).toBe(1);
	expect(removed).toBe(1);
});

test("stale question cancellation preserves newer waiting state and terminal phases", () => {
	const waiting = reduceTurnState(
		{ ...INITIAL_TURN_STATE, turnId: "turn", runningTools: 1 },
		{
			type: "question_request",
			questionId: "new",
			questions: [],
		},
	);
	expect(
		reduceTurnState(waiting, { type: "question_cancelled", questionId: "old" }),
	).toBe(waiting);
	expect(
		reduceTurnState(waiting, { type: "question_cancelled", questionId: "new" })
			.phase,
	).toBe("tool");
	const complete = { ...waiting, phase: "complete" as const };
	expect(
		reduceTurnState(complete, { type: "question_cancelled", questionId: "new" })
			.phase,
	).toBe("complete");
});

test("permission withdrawal preserves newer prompts and closes its matching overlay", () => {
	let hidden = 0;
	let removed = 0;
	const noop = () => {};
	const ctx = {
		turnState: reduceTurnState(INITIAL_TURN_STATE, {
			type: "permission_request",
			toolCallId: "new",
			toolName: "bash",
			args: {},
		}),
		pendingPermission: { toolCallId: "new", toolName: "bash" },
		permissionPopup: { hide: () => hidden++ },
		workSurface: { setPhase: noop },
		statusPanel: { update: noop, startAnimation: noop, stopAnimation: noop },
		transcriptDisplay: { startAnimation: noop, stopAnimation: noop },
		tui: { requestRender: noop, removeOverlay: () => removed++ },
	} as unknown as BridgeEventHandlerCtx;
	handleEvent(ctx, { type: "permission_cancelled", toolCallId: "old" }, noop);
	expect(hidden).toBe(0);
	expect(ctx.turnState.phase).toBe("approval");
	handleEvent(ctx, { type: "permission_cancelled", toolCallId: "new" }, noop);
	expect(ctx.pendingPermission).toBeNull();
	expect(hidden).toBe(1);
	expect(removed).toBe(1);
	expect(ctx.turnState.phase).toBe("idle");
});

test("queue updates refresh an open manager while updating the pinned queue", () => {
	const snapshots: unknown[] = [];
	const noop = () => {};
	const ctx = {
		turnState: INITIAL_TURN_STATE,
		workSurface: { setPhase: noop },
		statusPanel: { update: noop, startAnimation: noop, stopAnimation: noop },
		transcriptDisplay: { startAnimation: noop, stopAnimation: noop },
		tui: { requestRender: noop },
		steerQueue: { setItems: (...items: unknown[]) => snapshots.push(items) },
		queueManager: {
			isVisibleOverlay: () => true,
			setQueues: (...items: unknown[]) => snapshots.push(items),
		},
	} as unknown as BridgeEventHandlerCtx;
	handleEvent(
		ctx,
		{
			type: "queue_update",
			steering: ["remaining"],
			followUp: [],
			nextTurn: ["send now"],
		},
		noop,
	);
	expect(snapshots).toEqual([
		[["remaining"], [], ["send now"]],
		[["remaining"], [], ["send now"]],
	]);
});
