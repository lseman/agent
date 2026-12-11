import { expect, test } from "bun:test";
import { type Item, listItems } from "./src/store.ts";

const items: Item[] = [
	{ id: 3, name: "delta", group: "b" },
	{ id: 1, name: "alpha", group: "a" },
	{ id: 4, name: "echo", group: "b" },
	{ id: 2, name: "bravo", group: "a" },
];

test("first page returns the first pageSize items in id order", () => {
	const result = listItems(items, { page: 1, pageSize: 2 });
	expect(result.items.map(item => item.id)).toEqual([1, 2]);
	expect(result.total).toBe(4);
});

test("pages are 1-based and cover every item exactly once", () => {
	const first = listItems(items, { page: 1, pageSize: 3 });
	const second = listItems(items, { page: 2, pageSize: 3 });
	expect(first.items.map(item => item.id)).toEqual([1, 2, 3]);
	expect(second.items.map(item => item.id)).toEqual([4]);
	expect(first.total).toBe(4);
	expect(second.total).toBe(4);
});

test("a page beyond the end is empty but keeps total", () => {
	const result = listItems(items, { page: 9, pageSize: 3 });
	expect(result.items).toEqual([]);
	expect(result.total).toBe(4);
});

test("empty input yields an empty page", () => {
	const result = listItems([], { page: 1, pageSize: 5 });
	expect(result.items).toEqual([]);
	expect(result.total).toBe(0);
});

test("rejects invalid page and pageSize", () => {
	expect(() => listItems(items, { page: 0 })).toThrow();
	expect(() => listItems(items, { page: -1 })).toThrow();
	expect(() => listItems(items, { pageSize: 0 })).toThrow();
	expect(() => listItems(items, { pageSize: 1.5 })).toThrow();
});

test("descending order reverses the key but keeps id tie-break ascending", () => {
	const result = listItems(items, { sortBy: "group", desc: true });
	// group descending (b before a), ids ascending within each group
	expect(result.items.map(item => item.id)).toEqual([3, 4, 1, 2]);
});

test("ascending group sort breaks ties by id", () => {
	const result = listItems(items, { sortBy: "group" });
	expect(result.items.map(item => item.id)).toEqual([1, 2, 3, 4]);
});

test("does not mutate the input array", () => {
	const source = [...items];
	listItems(items, { sortBy: "name", desc: true });
	expect(items).toEqual(source);
});
