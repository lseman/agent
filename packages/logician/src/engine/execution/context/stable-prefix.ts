/** Provider prefix snapshots are reused only when their serialized bytes match. */
export interface StablePrefixSnapshot {
	readonly systemPrompt: string;
	readonly toolDefinitions: readonly Record<string, unknown>[];
	readonly fingerprint: string;
}

export interface StablePrefixBuildOptions {
	includeDeferred?: boolean;
}

/** Small diagnostic digest; equality is checked against exact bytes, never this hash. */
function fingerprint(payload: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < payload.length; index++) {
		hash ^= payload.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}

function freezeJson<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) freezeJson(child);
		Object.freeze(value);
	}
	return value;
}

/**
 * Owns detached, immutable provider definitions. Tools may be replaced or mutated
 * under the same name; all serialized fields participate in change detection.
 */
export class StablePrefix {
	#snapshot: StablePrefixSnapshot | null = null;
	#version = 0;
	#bytes: string | undefined;
	get fingerprint(): string {
		return this.#snapshot?.fingerprint ?? "";
	}
	get version(): number {
		return this.#version;
	}
	get built(): boolean {
		return this.#snapshot !== null;
	}
	build(
		systemPrompt: string,
		toolDefinitions: readonly Record<string, unknown>[],
		_options?: StablePrefixBuildOptions,
	): boolean {
		const bytes = JSON.stringify({ systemPrompt, toolDefinitions });
		if (this.#snapshot && bytes === this.#bytes) return false;
		// JSON is the provider wire representation and gives the snapshot independent
		// ownership of nested schemas. Freeze only our copy, never caller objects.
		const detached = JSON.parse(bytes) as {
			systemPrompt: string;
			toolDefinitions: Record<string, unknown>[];
		};
		this.#snapshot = freezeJson({
			...detached,
			fingerprint: fingerprint(bytes),
		});
		this.#bytes = bytes;
		this.#version++;
		return true;
	}
	invalidate(): void {
		this.#snapshot = null;
		this.#bytes = undefined;
	}
	get(): StablePrefixSnapshot {
		if (!this.#snapshot)
			throw new Error("StablePrefix.get() called before build()");
		return this.#snapshot;
	}
}
