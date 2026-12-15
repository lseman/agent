/** Whether a session still has an automatically assigned placeholder title. */
export function isGeneratedSessionTitle(name: string): boolean {
	return name === "Untitled Session" || name === "New Session";
}

/** Derive a compact topic label from the first completed user/agent exchange. */
export function inferSessionTitle(
	content: string,
	agentResponse = "",
	maxLength = 60,
): string | null {
	if (!content?.trim()) return null;
	if (/^(?:hi|hello|hey|thanks|thank you|ok|okay)[!. ]*$/i.test(content.trim()))
		return null;
	const userTopic = extractSessionTopic(content);
	const responseTopic = extractSessionTopic(agentResponse, true);
	const userWords = userTopic?.split(/\s+/) || [];
	const userIsVague =
		!userTopic ||
		userWords.length < 4 ||
		/^(?:do|fix|change|update|add|remove|clean|check|try|yes|no)\s+(?:it|this|that|these|those)\b/i.test(
			userTopic,
		);
	const topic =
		userIsVague && responseTopic ? responseTopic : userTopic || responseTopic;
	if (!topic) return null;

	const firstClause =
		topic.split(/(?<=[.!?])\s+|\s+[—–]\s+|;\s+/)[0]?.trim() || topic;
	const words = firstClause.split(" ");
	let title = words.slice(0, 10).join(" ");
	if (words.length > 10 || title.length > maxLength) {
		title = `${title.slice(0, maxLength - 1).trimEnd()}…`;
	}
	return title.charAt(0).toUpperCase() + title.slice(1);
}

function extractSessionTopic(
	content: string | null | undefined,
	fromAgent = false,
): string | null {
	if (!content) return null;
	const lines = content
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0)
		.filter(
			line =>
				!/^#{1,6}\s*(?:files? mentioned(?: by the user)?|my request for codex)\s*:?$/i.test(
					line,
				),
		)
		.filter(line => !/^(?:file|attachment):\s*[/\\]/i.test(line));
	let topic = lines.find(line => !/^[-*]\s*[/\\]/.test(line)) || "";
	topic = topic
		.replace(/^#{1,6}\s*/, "")
		.replace(/^(?:my request for codex|request)\s*:\s*/i, "")
		.replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+/i, "")
		.replace(/^(?:please\s+)?(?:we|i)\s+(?:need|want)\s+(?:you\s+)?to\s+/i, "")
		.replace(
			fromAgent
				? /^(?:i(?:'ve| have)?\s+)?(?:implemented|fixed|updated|added|removed|changed|completed)\s+/i
				: /$^/,
			"",
		)
		.replace(/^please\s+/i, "")
		.replace(/\s+/g, " ")
		.trim();

	if (
		!topic ||
		/^(?:hi|hello|hey|thanks|thank you|ok|okay)[!. ]*$/i.test(topic)
	) {
		return null;
	}
	return topic;
}
