import type { AgentHooks } from "../contracts/messages.ts";
import type { HookEventName, HookRegistration, PolicyModule } from "./types.ts";

export interface HookEntry<H> extends HookRegistration {
	readonly id: string;
	readonly handler: H;
	readonly policy?: Pick<PolicyModule, "id" | "kind"> | undefined;
}

/** Registration lifetime and identity. Event reducers live in HookBus. */
export class HookRegistry {
	private readonly byEvent = new Map<
		HookEventName,
		Map<string, HookEntry<unknown>>
	>();
	private readonly byId = new Map<string, HookEntry<unknown>>();
	private nextAnonymousId = 0;

	on<E extends HookEventName>(
		event: E,
		handler: NonNullable<AgentHooks[E]>,
		registration: HookRegistration,
		policy?: Pick<PolicyModule, "id" | "kind">,
	): () => void {
		const id = registration.id ?? `${event}#${++this.nextAnonymousId}`;
		if (this.byId.has(id)) throw new Error(`Duplicate hook handler id: ${id}`);
		const entry: HookEntry<NonNullable<AgentHooks[E]>> = {
			...registration,
			id,
			handler,
			policy,
		};
		let handlers = this.byEvent.get(event);
		if (!handlers) {
			handlers = new Map();
			this.byEvent.set(event, handlers);
		}
		handlers.set(id, entry);
		this.byId.set(id, entry);
		return () => {
			if (!this.contains(entry)) return;
			this.byId.delete(id);
			handlers.delete(id);
		};
	}

	register(
		hooks: AgentHooks,
		registration: HookRegistration,
		policy?: Pick<PolicyModule, "id" | "kind">,
	): () => void {
		const removals: Array<() => void> = [];
		try {
			for (const event of Object.keys(hooks) as HookEventName[]) {
				const handler = hooks[event];
				if (!handler) continue;
				removals.push(
					this.on(
						event,
						handler,
						{
							...registration,
							...(registration.id !== undefined
								? { id: `${registration.id}:${event}` }
								: {}),
						},
						policy,
					),
				);
			}
		} catch (error) {
			for (const remove of removals) remove();
			throw error;
		}
		return () => {
			for (const remove of removals) remove();
		};
	}

	/** Snapshot order; removed entries are checked again before invocation. */
	entries<E extends HookEventName>(
		event: E,
	): Array<HookEntry<NonNullable<AgentHooks[E]>>> {
		// Each event map is populated only by on(event, AgentHooks[event]).
		return [...(this.byEvent.get(event)?.values() ?? [])] as Array<
			HookEntry<NonNullable<AgentHooks[E]>>
		>;
	}

	hasHandlers(event: HookEventName): boolean {
		return (this.byEvent.get(event)?.size ?? 0) > 0;
	}

	contains(entry: HookEntry<unknown>): boolean {
		return this.byId.get(entry.id) === entry;
	}
}
