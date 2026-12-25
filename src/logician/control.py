"""Remove terminal control sequences from text the terminal did not ask for."""

import re

# CSI; OSC, DCS, PM, APC and SOS strings; charset and other short escapes. C1 forms included.
SEQUENCE = re.compile(
    r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]"
    r"|(?:\x1b[\]PX^_]|[\x9d\x90\x98\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)"
    r"|\x1b[ -/]+[0-~]"
    r"|\x1b[0-OQ-WYZ\\`-~]"
)
PARTIAL = re.compile(
    r"(?:(?:\x1b\[|\x9b)[0-?]*[ -/]*"
    r"|(?:\x1b[\]PX^_]|[\x9d\x90\x98\x9e\x9f])[^\x07\x1b\x9c]*\x1b?"
    r"|\x1b[ -/]*)\Z"
)
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
STYLE = re.compile(r"\x1b\[[0-9;:]*m|\x1b\]8;[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)")
PENDING_LIMIT = 4096


def clean(value):
    """Strip control sequences from text, including text nested in lists and dictionaries."""
    if isinstance(value, str):
        return CONTROL.sub("", SEQUENCE.sub("", value))
    if isinstance(value, dict):
        return {key: clean(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(item) for item in value]
    return value


def clean_styled(text):
    """Strip control sequences from rendered output, keeping only colors and hyperlinks."""
    parts, end = [], 0
    for match in STYLE.finditer(text):
        parts.extend((clean(text[end:match.start()]), match.group()))
        end = match.end()
    return "".join([*parts, clean(text[end:])])


class StreamCleaner:
    """Clean streamed text whose control sequences may be split across chunks."""

    def __init__(self):
        self._pending = ""

    def feed(self, text):
        text = SEQUENCE.sub("", self._pending + text)
        partial = PARTIAL.search(text)
        # A sequence that never ends must not hide the rest of the stream.
        if partial and len(text) - partial.start() <= PENDING_LIMIT:
            self._pending = text[partial.start():]
            text = text[:partial.start()]
        else:
            self._pending = ""
        return clean(text)

    def flush(self):
        text, self._pending = self._pending, ""
        return clean(text)
