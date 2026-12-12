// ── Hub Message Bus ──────────────────────────────────────────────────────────
// Shared in-memory coordination layer for spawned subagents. Each spawned agent
// registers with the bus, can send messages to peers, wait for responses, and
// observe the status of its siblings.

interface HubMessage {
	/** Unique message identifier. */
	id: string;
	/** Unix timestamp (ms). */
	timestamp: number;
	/** Sender agent ID. */
	from: string;
	/** Recipient agent ID or "*" for broadcast. */
	to: string;
	/** Message body. */
	body: string;
	/** Optional metadata. */
	meta?: Record<string, unknown>;
}

interface HubAgentInfo {
	/** Unique agent ID (e.g. "agent_abc123"). */
	id: string;
	/** Agent definition name (e.g. "general", "explorer"). */
	agent: string;
	/** Task description. */
	task: string;
	/** Current status. */
	status: "running" | "completed" | "failed" | "cancelled";
	/** Position within a spawn_agents batch, if applicable. */
	taskIndex?: number;
	/** Arbitrary result/error string after completion. */
	result?: string;
}

export interface HubMessageBus {
	/** Register an agent with the bus. */
	register(id: string, info: HubAgentInfo): void;
	/** Remove an agent from the bus. */
	unregister(id: string): void;
	/**
	 * Send a message from `from` to `to` (an agent ID or "*" for broadcast).
	 * Synchronous — the message is immediately available in the recipient's inbox.
	 */
	send(
		from: string,
		to: string,
		body: string,
		meta?: Record<string, unknown>,
	): HubMessage;
	/**
	 * Observe messages without draining inboxes. With recipient, handles filter
	 * senders in that recipient's inbox. Without it, handles identify inboxes
	 * for legacy host callers. Aborting rejects; reset/unregister settles empty.
	 * Returns collected messages sorted by timestamp.
	 */
	wait(
		handles: string[],
		timeoutMs?: number,
		options?: { signal?: AbortSignal; recipient?: string },
	): Promise<HubMessage[]>;
	/** List all registered agents and their statuses. */
	jobs(): HubAgentInfo[];
	/**
	 * Drain and return all messages addressed to `agentId` (including broadcasts).
	 * Messages are removed from the inbox so subsequent calls return only newer ones.
	 */
	inbox(agentId: string): HubMessage[];
	/** Signal that an agent has completed (success or failure). */
	complete(
		id: string,
		status: "completed" | "failed" | "cancelled",
		result?: string,
	): void;
	/** Get all messages ever sent through this bus. */
	allMessages(): HubMessage[];
	/** Reset all state (for re-use). */
	reset(): void;
}

interface _AgentEntry {
	id: string;
	info: HubAgentInfo;
	/** Incoming messages not yet drained by inbox(). */
	inbox: HubMessage[];
}

export function createHubMessageBus(): HubMessageBus {
	const agents = new Map<string, _AgentEntry>();
	const allMessages: HubMessage[] = [];
	const waiters = new Set<{
		check(): void;
		finish(messages: HubMessage[]): void;
		involves(id: string): boolean;
	}>();
	const notify = () => {
		for (const waiter of [...waiters]) waiter.check();
	};
	let nextId = 0;

	function genId(): string {
		return String(nextId++);
	}

	return {
		register(id, info) {
			if (agents.has(id)) {
				return; // already registered
			}
			agents.set(id, { id, info, inbox: [] });
		},

		unregister(id) {
			agents.delete(id);
			for (const waiter of [...waiters])
				if (waiter.involves(id)) waiter.finish([]);
		},

		send(from, to, body, meta) {
			const msg: HubMessage = {
				id: genId(),
				timestamp: Date.now(),
				from,
				to,
				body,
				meta,
			};
			allMessages.push(msg);

			// Deliver to target agent(s)
			const targets = to === "*" ? Array.from(agents.keys()) : [to];
			for (const targetId of targets) {
				const entry = agents.get(targetId);
				if (entry) {
					entry.inbox.push(msg);
				}
			}

			notify();
			return msg;
		},

		wait(handles, timeoutMs, options = {}) {
			const { signal, recipient } = options;
			if (signal?.aborted)
				return Promise.reject(
					signal.reason ?? new DOMException("Peer wait aborted", "AbortError"),
				);
			if (
				timeoutMs !== undefined &&
				(!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647)
			)
				return Promise.reject(new RangeError("Invalid peer wait timeout"));
			const targets = new Set(handles);
			return new Promise<HubMessage[]>((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				let settled = false;
				const cleanup = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", abort);
					waiters.delete(waiter);
				};
				const finish = (messages: HubMessage[]) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve([...messages].sort((a, b) => a.timestamp - b.timestamp));
				};
				const abort = () => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(
						signal?.reason ??
							new DOMException("Peer wait aborted", "AbortError"),
					);
				};
				const check = () => {
					const messages =
						recipient !== undefined
							? (agents.get(recipient)?.inbox ?? []).filter(message =>
									targets.has(message.from),
								)
							: [...targets].flatMap(id => agents.get(id)?.inbox ?? []);
					const complete = [...targets].every(id => {
						const entry = agents.get(id);
						return entry && entry.info.status !== "running";
					});
					if (messages.length || !targets.size || complete) finish(messages);
				};
				const waiter = {
					check,
					finish,
					involves: (id: string) => recipient === id || targets.has(id),
				};
				waiters.add(waiter);
				signal?.addEventListener("abort", abort, { once: true });
				if (timeoutMs !== undefined)
					timer = setTimeout(() => finish([]), timeoutMs);
				if (signal?.aborted) abort();
				else check();
			});
		},

		jobs() {
			return Array.from(agents.values()).map(e => ({ ...e.info }));
		},

		inbox(agentId) {
			const entry = agents.get(agentId);
			if (!entry) return [];
			const msgs = [...entry.inbox];
			entry.inbox = [];
			return msgs;
		},

		complete(id, status, result) {
			const entry = agents.get(id);
			if (entry) {
				entry.info.status = status;
				entry.info.result = result;
			}
			notify();
		},

		allMessages() {
			return [...allMessages];
		},

		reset() {
			for (const waiter of [...waiters]) waiter.finish([]);
			agents.clear();
			allMessages.length = 0;
			nextId = 0;
		},
	};
}
