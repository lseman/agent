"""Port of Oh My Pi v19.8.6 normalization and fixed-grid shape selection.

Upstream license: _snapcompact_native/LICENSE.upstream. Rules are copied from
packages/snapcompact/src/snapcompact.ts at the revision recorded in UPSTREAM.json.
"""

import json
import math
import re
import unicodedata
from pathlib import Path

import regex

RULES = json.loads(Path(__file__).with_name("_snapcompact_rules.json").read_text())
CHAR_FOLD, EMOJI_FOLD = RULES["CHAR_FOLD"], RULES["EMOJI_FOLD"]
NEWLINE_GLYPH = "█"
DIM_ON, DIM_OFF = "\x0e", "\x0f"
ANSI = re.compile(r"\x1b\].*?(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[()][0-2A-Z]|\x1b[@-_]", re.DOTALL)
PRIVATE = regex.compile(r"\p{Co}+")
COLLAPSIBLE = regex.compile(r"[\x09-\x0d \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\p{Cf}]+")
PICTOGRAPH = regex.compile(r"\p{Extended_Pictographic}")
UNRENDERABLE = regex.compile(r"[\p{Cc}\p{Mn}\p{Me}\p{Cs}\p{Noncharacter_Code_Point}]")
SHAPES = {"8on22-bw": (8, 22), "8on16-bw": (8, 16),
          "11on16-bw": (11, 16), "cjk16-bw": (16, 22)}


def _latin(code):
    return 0x20 <= code < 0x7f or 0xa0 <= code <= 0xff


def _fold_ascii(char):
    decomposed = "".join(c for c in unicodedata.normalize("NFKD", char)
                         if not unicodedata.category(c).startswith("M"))
    if decomposed == char:
        return None
    parts = []
    for part in decomposed:
        if _latin(ord(part)):
            parts.append(part)
        elif part in CHAR_FOLD:
            parts.append(CHAR_FOLD[part])
        else:
            return None
    return "".join(parts)


def _input(text):
    text = PRIVATE.sub("", ANSI.sub("", text))

    def collapse(match):
        run = match[0]
        if any(c in run for c in "\n\r\u2028\u2029"):
            return NEWLINE_GLYPH
        return " " if any(unicodedata.category(c) != "Cf" for c in run) else ""

    return unicodedata.normalize("NFC", COLLAPSIBLE.sub(collapse, text).strip(" █"))


def normalize(text):
    out = []
    for char in _input(text):
        code = ord(char)
        if _latin(code) or char in (DIM_ON, DIM_OFF, NEWLINE_GLYPH):
            out.append(char)
        elif char in EMOJI_FOLD or char in CHAR_FOLD:
            out.append(EMOJI_FOLD.get(char, CHAR_FOLD.get(char)))
        elif 0x2500 <= code <= 0x257f:
            out.append("|" if code in (0x2502, 0x2503) else "-" if code in (0x2500, 0x2501) else "+")
        elif (fold := _fold_ascii(char)) is not None:
            out.append(fold)
        elif not PICTOGRAPH.fullmatch(char) and unicodedata.category(char) != "Cc":
            out.append(char)
    return re.sub(" +", " ", "".join(out)).strip(" █")


def renderable(text):
    return "".join(c for c in text if c in (DIM_ON, DIM_OFF) or not UNRENDERABLE.fullmatch(c))


def wide(char):
    code = ord(char)
    return any(start <= code <= end for start, end in (
        (0x1100, 0x115f), (0x2e80, 0x2eff), (0x2f00, 0x2fdf), (0x3000, 0x303e),
        (0x3041, 0x33ff), (0x3400, 0x4dbf), (0x4e00, 0x9fff), (0xa000, 0xa4cf),
        (0xac00, 0xd7a3), (0xf900, 0xfaff), (0xfe30, 0xfe4f), (0xff00, 0xff60),
        (0xffe0, 0xffe6), (0x20000, 0x2fffd), (0x30000, 0x3fffd)))


def resolve_shape(text, variant="auto", frame_size=1568):
    if variant == "auto":
        chars = [c for c in _input(text) if c not in (" ", DIM_ON, DIM_OFF, NEWLINE_GLYPH)
                 and not UNRENDERABLE.fullmatch(c)]
        count = sum(wide(c) for c in chars)
        variant = "cjk16-bw" if count >= 8 and count / max(1, len(chars)) >= .25 else "8on22-bw"
    if variant not in SHAPES or type(frame_size) is not int or not 64 <= frame_size <= 2576:
        raise ValueError("Unsupported SnapCompact shape or frame size")
    width, height = SHAPES[variant]
    return {"variant": variant, "cell_width": width, "cell_height": height,
            "wide_cells": variant != "cjk16-bw", "frame_size": frame_size, "detail": "original"}


def image_tokens(width, height):
    # Upstream OpenAI-compatible 'original' patch estimate. A request estimate,
    # not a claim about this server's tokenizer or measured usage.
    return math.ceil(math.ceil(width / 32) * math.ceil(height / 32) * 1.2)


def _strip_dim(text):
    return text.replace(DIM_ON, "").replace(DIM_OFF, "")


def _truncate(text, limit):
    if limit is None or len(text) <= limit:
        return text
    head = math.floor(limit * .6 + .5)
    tail = limit - head
    return f"{text[:head]} […{len(text) - limit}ch elided…] {text[-tail:] if tail else ''}"


ELIDED_MARKER = r"\[(?:…|\.{3})\d+ch elided(?:…|\.{3})\]"
TOKEN = r"[\w!#$%&'*+.^|~-]+"
DATA_URL = re.compile(
    rf"data:([A-Za-z][\w.+-]*/[\w.+-]+(?:;{TOKEN}={TOKEN})*);base64,"
    rf"([A-Za-z0-9+/=]*(?:\s*{ELIDED_MARKER}\s*[A-Za-z0-9+/=]*)?)(\s*\))?", re.IGNORECASE | re.ASCII)
ELISION = re.compile(rf"\s*{ELIDED_MARKER}\s*")
BASE64 = re.compile(r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)")


def _markdown_start(text, index, cursor):
    while index > cursor and text[index - 1].isspace():
        index -= 1
    if index - 2 < cursor or text[index - 2:index] != "](":
        return None
    opener = None
    for position in range(index - 3, cursor - 1, -1):
        if text[position] in "]\n":
            break
        if text[position] == "[":
            opener = position
    if opener is not None and opener > cursor and text[opener - 1] == "!":
        opener -= 1
    return opener


def _elide_urls(text):
    """Port atomic data-URL elision, including Markdown and previously cut bytes."""
    parts, cursor = [], 0
    for match in DATA_URL.finditer(text):
        payload, closer = match[2], match[3]
        marker = ELISION.search(payload)
        if not marker and not BASE64.fullmatch(payload) and len(payload) < 40:
            parts.append(text[cursor:match.end()])
            cursor = match.end()
            continue
        count = len(payload)
        if marker:
            count += int(re.search(r"\d+", marker[0])[0]) - len(marker[0])
        placeholder = f"[data URL omitted: {match[1]}, {count} base64 chars]"
        opener = _markdown_start(text, match.start(), cursor)
        start = opener if opener is not None else match.start()
        parts.append(text[cursor:start])
        if opener is not None and closer is not None:
            parts.append(placeholder)
        else:
            parts.extend([text[opener:match.start()] if opener is not None else "", placeholder, closer or ""])
        cursor = match.end()
    parts.append(text[cursor:])
    return "".join(parts)


def serialize_conversation(messages, *, bounded=True):
    """Port upstream scopes and tool-result merging to OpenAI chat records.

    Full original records are stored separately. Bounded frames use the upstream
    2000/500/2000 tool-result/argument/call caps and 60:40 head/tail truncation.
    """
    parts = []
    last = None

    def push(prefix, content):
        nonlocal last
        if parts and last == prefix:
            separator = "" if parts[-1].endswith("\n") or content.startswith("\n") else "\n"
            parts[-1] += separator + content
        else:
            parts.append(prefix + content)
            last = prefix

    results = {m["tool_call_id"]: m.get("content", "") for m in messages
               if m["role"] == "tool" and m.get("tool_call_id")}
    merged = set()

    def output(text):
        body = _truncate(_elide_urls(_strip_dim(text)), 2000 if bounded else None)
        return f"<out>\n{DIM_ON}{body}{DIM_OFF}\n</out>"

    for message in messages:
        role = message["role"]
        if role == "user":
            content = message.get("content") or ""
            if message.get("images"):
                content += "\n" + "\n".join("[IMAGE] " + json.dumps(image, ensure_ascii=False)
                                               for image in message["images"])
            if content:
                push("¶user:", _strip_dim(content))
        elif role == "assistant":
            if thought := message.get("reasoning_content"):
                push("¶think:", _strip_dim(thought))
            if (message.get("content") or "").strip():
                push("¶ai:", _strip_dim(message["content"]))
            for call in message.get("tool_calls", []):
                function = call["function"]
                try:
                    args = json.loads(function["arguments"])
                except ValueError:
                    args = {"raw_arguments": function["arguments"]}
                if not isinstance(args, dict):
                    args = {"arguments": args}
                values = ", ".join(key + "=" + _truncate(_elide_urls(json.dumps(value, ensure_ascii=False,
                                              separators=(",", ":"))), 500 if bounded else None)
                                   for key, value in args.items())
                content = function["name"] + "(" + _truncate(values, 2000 if bounded else None) + ")"
                if call["id"] in results:
                    merged.add(call["id"])
                    content += "\n" + output(results[call["id"]])
                push("¶call:", content)
        elif role == "tool" and message.get("tool_call_id") not in merged and message.get("content"):
            push("¶call:", "\n" + output(message["content"]))
    return "\n\n".join(parts)
