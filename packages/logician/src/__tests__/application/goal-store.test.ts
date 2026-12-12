import { expect, test } from "bun:test";
import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GoalStore } from "../../features/commands/goal-store.ts";
import { GoalTracker } from "../../features/commands/goal-tracker.ts";

test("goal snapshots are atomic, private, scoped to hashed session IDs, and removable", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "logician-goal-store-"));
	try {
		const store = new GoalStore(directory);
		const tracker = new GoalTracker();
		tracker.set("run checks", 4);
		await store.save("../../escape", tracker.getState());
		const names = await readdir(directory);
		expect(names).toHaveLength(1);
		expect(names[0]).toMatch(/^[a-f0-9]{64}\.json$/);
		const file = path.join(directory, names[0] as string);
		if (process.platform !== "win32")
			expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(await store.load("../../escape")).toEqual(tracker.getState());
		expect(await store.load("other")).toBeNull();
		await writeFile(
			file,
			JSON.stringify({
				...JSON.parse(await readFile(file, "utf8")),
				maxTurns: -1,
			}),
		);
		await expect(store.load("../../escape")).rejects.toThrow(
			"Invalid saved goal",
		);
		await store.save("../../escape", null);
		expect(await readdir(directory)).toEqual([]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("goal restore rejects checkpoints claiming an evaluation from a future turn", async () => {
	const directory = await mkdtemp(
		path.join(tmpdir(), "logician-invalid-checkpoint-"),
	);
	try {
		const store = new GoalStore(directory);
		const tracker = new GoalTracker();
		tracker.set("repair", 5);
		tracker.recordEvaluation(false, "Tests still fail");
		await store.save("session", tracker.getState());
		expect((await store.load("session"))?.lastEvaluatedTurn).toBe(1);
		const [name] = await readdir(directory);
		if (!name) throw new Error("Missing saved goal");
		const file = path.join(directory, name);
		await writeFile(
			file,
			JSON.stringify({
				...JSON.parse(await readFile(file, "utf8")),
				lastEvaluatedTurn: 10,
			}),
		);
		await expect(store.load("session")).rejects.toThrow(
			"Invalid saved goal checkpoint",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
