import { expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMutationSession } from "../../tools/mutation/session.ts";
import { createEditStore } from "../../tools/support/edit-store.ts";
import { appendToFile, atomicWriteFile } from "../../utilities/atomic-write.ts";

test("atomic replacement rejects changed content and cleans its temporary file", async () => {
	const directory = mkdtempSync(join(tmpdir(), "atomic-stale-"));
	const file = join(directory, "file");
	try {
		writeFileSync(file, "external change");
		await expect(
			atomicWriteFile(file, "replacement", { expectedContent: "original" }),
		).rejects.toThrow(/changed/);
		expect(readFileSync(file, "utf8")).toBe("external change");
		expect(readdirSync(directory)).toEqual(["file"]);
		await atomicWriteFile(file, "accepted", {
			expectedContent: "external change",
		});
		expect(readFileSync(file, "utf8")).toBe("accepted");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("atomic creation and explicit content-check bypass retain their contracts", async () => {
	const directory = mkdtempSync(join(tmpdir(), "atomic-create-"));
	const file = join(directory, "file");
	try {
		await atomicWriteFile(file, "new", { expectedMissing: true });
		await expect(
			atomicWriteFile(file, "clobber", { expectedMissing: true }),
		).rejects.toThrow(/created/);
		expect(readFileSync(file, "utf8")).toBe("new");
		await atomicWriteFile(file, "override", {
			expectedContent: "wrong",
			skipContentCheck: true,
		});
		expect(readFileSync(file, "utf8")).toBe("override");
		expect(readdirSync(directory)).toEqual(["file"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("cancellation after temp preparation preserves the destination and removes the temp file", async () => {
	const directory = mkdtempSync(join(tmpdir(), "atomic-cancel-"));
	const file = join(directory, "file");
	const controller = new AbortController();
	const reason = new Error("cancel before rename");
	try {
		writeFileSync(file, "original");
		await expect(
			atomicWriteFile(file, "must not commit", {
				signal: controller.signal,
				// This precondition is read only after the temporary file has been prepared.
				get expectedContent() {
					controller.abort(reason);
					return "original";
				},
			}),
		).rejects.toBe(reason);
		expect(readFileSync(file, "utf8")).toBe("original");
		expect(readdirSync(directory)).toEqual(["file"]);
		await expect(
			atomicWriteFile(join(directory, "new"), "content", {
				signal: controller.signal,
			}),
		).rejects.toBe(reason);
		expect(readdirSync(directory)).toEqual(["file"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("cancelled mutation owners reject apply, delete, move, and append without touching files", async () => {
	const directory = mkdtempSync(join(tmpdir(), "mutation-owner-cancel-"));
	const file = join(directory, "file");
	const controller = new AbortController();
	controller.abort(new Error("owner cancelled"));
	try {
		writeFileSync(file, "original");
		const mutation = createMutationSession(createEditStore(), directory, {
			signal: controller.signal,
		});
		await expect(
			mutation.apply({
				path: file,
				before: "original",
				beforeHash: "",
				after: "replacement",
			}),
		).rejects.toBe(controller.signal.reason);
		await expect(mutation.delete(file, "original")).rejects.toBe(
			controller.signal.reason,
		);
		await expect(
			mutation.move(file, join(directory, "moved"), "original"),
		).rejects.toBe(controller.signal.reason);
		await expect(
			appendToFile(file, "suffix", { signal: controller.signal }),
		).rejects.toBe(controller.signal.reason);
		const activeOwner = createMutationSession(createEditStore(), directory, {
			signal: new AbortController().signal,
		});
		await expect(
			activeOwner.apply(
				{
					path: file,
					before: "original",
					beforeHash: "",
					after: "replacement",
				},
				{ signal: controller.signal },
			),
		).rejects.toBe(controller.signal.reason);
		expect(readFileSync(file, "utf8")).toBe("original");
		expect(readdirSync(directory)).toEqual(["file"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

for (const operation of ["apply", "delete", "move"] as const) {
	test(`mutation receipts preserve ${operation} commit after bookkeeping fails`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "mutation-receipt-"));
		const file = join(directory, "source");
		const destination = join(directory, "destination");
		try {
			writeFileSync(file, "before");
			const store = createEditStore();
			store.clearSnapshot = () => {
				throw new Error("bookkeeping failed");
			};
			const session = createMutationSession(store, directory);
			const result =
				operation === "apply"
					? await session.apply({
							path: file,
							before: "before",
							beforeHash: "",
							after: "after",
						})
					: operation === "delete"
						? await session.delete(file, "before")
						: await session.move(file, destination, "before");
			expect(result.applied).toBe(true);
			expect(result.filesAffected).toBe(1);
			expect(result.error).toContain("bookkeeping failed");
			if (operation === "apply")
				expect(readFileSync(file, "utf8")).toBe("after");
			else expect(existsSync(file)).toBe(false);
			if (operation === "move") {
				expect(result.path).toBe(destination);
				expect(readFileSync(destination, "utf8")).toBe("before");
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

test("empty-file creation is a mutation while an existing empty file is a no-op", async () => {
	const directory = mkdtempSync(join(tmpdir(), "empty-mutation-"));
	const file = join(directory, "empty");
	try {
		const session = createMutationSession(createEditStore(), directory);
		const proposal = {
			path: file,
			before: "",
			beforeHash: "",
			after: "",
			newFile: true,
		};
		const created = await session.apply(proposal);
		expect(created.applied).toBe(true);
		expect(created.changed).toBe(true);
		expect(created.filesAffected).toBe(1);
		expect(created.linesChanged).toBe(0);
		expect(readFileSync(file, "utf8")).toBe("");
		const duplicate = await session.apply(proposal);
		expect(duplicate.applied).toBe(false);
		expect(duplicate.error).toContain("already exists");
		const unchanged = await session.apply({ ...proposal, newFile: false });
		expect(unchanged.applied).toBe(false);
		expect(unchanged.changed).toBe(false);
		expect(unchanged.filesAffected).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
