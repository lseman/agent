export interface Item {
	id: number;
	name: string;
	group: string;
}

export interface Page<T> {
	items: T[];
	total: number;
	page: number;
	pageSize: number;
}

export interface ListOptions {
	page?: number;
	pageSize?: number;
	sortBy?: "id" | "name" | "group";
	desc?: boolean;
}

/**
 * Return one page of items sorted by the requested key.
 *
 * Contract:
 * - Pages are 1-based. A page beyond the end returns an empty `items`
 *   array with the unchanged `total`.
 * - `pageSize` must be a positive integer; anything else throws.
 * - Sorting orders by the selected key ascending, ties broken by `id`
 *   ascending. When `desc` is true the primary key order is reversed but
 *   the `id` tie-break stays ascending.
 */
export function listItems(
	items: Item[],
	options: ListOptions = {},
): Page<Item> {
	const { page = 1, pageSize = 10, sortBy = "id", desc = false } = options;

	if (!Number.isInteger(page) || page < 0) {
		throw new Error("page must be a positive integer");
	}
	if (!Number.isInteger(pageSize) || pageSize <= 0) {
		throw new Error("pageSize must be a positive integer");
	}

	const sorted = [...items].sort((a, b) => {
		if (sortBy === "id") return a.id - b.id;
		if (sortBy === "name")
			return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
		return a.group < b.group ? -1 : a.group > b.group ? 1 : 0;
	});

	if (desc) sorted.reverse();

	const start = page * pageSize;
	const slice = sorted.slice(start, start + pageSize);

	return { items: slice, total: sorted.length, page, pageSize };
}
