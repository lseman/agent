"""The ask_user tool: structured questionnaires for blocking user decisions."""

MAX_QUESTIONS = 8
MAX_CHOICES = 10
MAX_TEXT = 500

ASK_TOOL = {
    "type": "function",
    "function": {
        "name": "ask_user",
        "description": (
            "Ask the user one or more concise, structured questions through an interactive "
            "questionnaire instead of guessing. Use when a missing user decision materially "
            "changes scope, architecture, behavior, risk, or an irreversible action, especially "
            "when several independent decisions can be collected together. Do not ask about "
            "facts discoverable from the repository, configuration, or the conversation, and do "
            "not ask merely to validate an obvious implementation detail. Returns a JSON object "
            "of answers keyed by question id, or '__dismissed__' when the user dismisses the "
            "questionnaire without answering."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "description": "Independent questions answered together; prefer this over the legacy single-question shape.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string", "description": "Stable key the answer is returned under; generated when omitted."},
                            "header": {"type": "string", "description": "Scannable one- or two-word label for the question."},
                            "question": {"type": "string"},
                            "choices": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "value": {"type": "string"},
                                        "label": {"type": "string"},
                                        "description": {"type": "string"},
                                    },
                                    "required": ["value"],
                                },
                            },
                        },
                        "required": ["question", "choices"],
                    },
                },
                "question": {"type": "string", "description": "Legacy single-question form: the question text."},
                "choices": {"type": "array", "items": {"type": "string"}, "description": "Legacy single-question form: the choices."},
            },
            "additionalProperties": False,
        },
    },
}


def _clamp(text, field):
    text = str(text).strip()
    if len(text) > MAX_TEXT:
        raise ValueError(f"{field} exceeds {MAX_TEXT} characters")
    return text


def _choice(raw, position):
    if isinstance(raw, str):
        raw = {"value": raw}
    if not isinstance(raw, dict):
        raise ValueError(f"choice {position} must be a string or an object")  # noqa: TRY004
    value = raw.get("value")
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"choice {position} needs a nonempty value")
    return {"value": value, "label": _clamp(raw.get("label") or value, "choice label") or value,
            "description": _clamp(raw.get("description") or "", "choice description")}


def normalize(arguments):
    """Validate ask_user arguments into a list of question dicts."""
    if not isinstance(arguments, dict):
        raise ValueError("ask_user arguments must be an object")  # noqa: TRY004
    if "questions" in arguments:
        if set(arguments) - {"questions"}:
            raise ValueError("the questions form accepts only a questions key")
        raw = arguments["questions"]
        if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_QUESTIONS:
            raise ValueError(f"questions must be a list of 1 to {MAX_QUESTIONS} questions")
        legacy = False
    elif "question" in arguments:
        if set(arguments) - {"question", "choices"}:
            raise ValueError("the single-question form accepts only question and choices")
        raw = [arguments]
        legacy = True
    else:
        raise ValueError("Provide questions, or a single question with choices")
    questions, seen = [], set()
    for index, item in enumerate(raw, 1):
        if not isinstance(item, dict):
            raise ValueError(f"question {index} must be an object")  # noqa: TRY004
        text = item.get("question")
        if not isinstance(text, str) or not text.strip():
            raise ValueError(f"question {index} needs nonempty question text")
        choices = item.get("choices")
        if not isinstance(choices, list) or not 2 <= len(choices) <= MAX_CHOICES:
            raise ValueError(f"question {index} needs 2 to {MAX_CHOICES} choices")
        choices = [_choice(choice, f"{index}.{position}") for position, choice in enumerate(choices, 1)]
        if len({choice["value"] for choice in choices}) != len(choices):
            raise ValueError(f"question {index} has duplicate choice values")
        question_id = item.get("id") or ("answer" if legacy else f"q{index}")
        if not isinstance(question_id, str) or not question_id.strip():
            raise ValueError(f"question {index} has an invalid id")
        if question_id in seen:
            raise ValueError(f"duplicate question id: {question_id}")
        seen.add(question_id)
        questions.append({"id": question_id, "header": _clamp(item.get("header") or "", "header"),
                          "question": _clamp(text, "question"), "choices": choices})
    return questions


class AskUser:
    """Validates ask_user calls and routes them to an optional presentation handler."""

    def __init__(self):
        # An async handler taking the normalized questions and returning an answers dict,
        # or None when the user dismissed the questionnaire.
        self.handler = None

    async def ask(self, arguments):
        questions = normalize(arguments)
        if self.handler is None:
            raise ValueError("ask_user needs an interactive terminal; no user is available to answer")
        answers = await self.handler(questions)
        return {"answers": answers if answers is not None else "__dismissed__"}
