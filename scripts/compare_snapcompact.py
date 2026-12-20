"""Compare text, Logician bitmaps, and an independently installed upstream renderer.

Opt-in live diagnostic: sends three requests to the explicitly selected endpoint.
Only generated test text is used. Nothing changes in the user's session store.
"""

import argparse
import base64
import json
import os
import random
import re
import subprocess
import tempfile
from pathlib import Path

import httpx2

from logician.images import ImageStore
from logician.snapcompact import EDGE_CHARS, build_archive

QUESTION = (
    "Read the transcript below. Return only a JSON object with the exact values for "
    "NEEDLE_ALPHA, NEEDLE_BETA and NEEDLE_GAMMA. Bitmap pages read left to right, top to bottom, "
    "in page order. A solid black cell indicates a newline. Do not guess."
)


def score(answer, expected):
    match = re.fullmatch(r"\s*```(?:json)?\s*\n(.*?)\n```\s*", answer, flags=re.DOTALL)
    try:
        values = json.loads(match[1] if match else answer)
    except ValueError:
        return 0
    if not isinstance(values, dict):
        return 0
    return sum(values.get(key) == value for key, value in expected.items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, help="Explicit OpenAI-compatible /v1 endpoint")
    parser.add_argument("--model", required=True)
    parser.add_argument("--reference-renderer", required=True, type=Path,
                        help="Copy snapcompact-reference.ts beside the upstream package installation")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--output", type=Path, help="Save the small report, never image base64")
    args = parser.parse_args()
    rng = random.Random(args.seed)
    expected = {key: rng.randbytes(4).hex() for key in ("NEEDLE_ALPHA", "NEEDLE_BETA", "NEEDLE_GAMMA")}
    filler = "Historical test result: parser passed, preserve whitespace and empty fields. "
    text = (f"NEEDLE_ALPHA={expected['NEEDLE_ALPHA']}\n" + filler * 200
            + f"\nNEEDLE_BETA={expected['NEEDLE_BETA']}\n" + filler * 200
            + f"\nNEEDLE_GAMMA={expected['NEEDLE_GAMMA']}")
    renderer = args.reference_renderer.resolve()
    rendered = subprocess.run(
        ["bun", str(renderer)], cwd=renderer.parent, input=json.dumps({"text": text, "model": args.model}),
        text=True, capture_output=True, check=True, timeout=60,
    )
    upstream = json.loads(rendered.stdout)
    report = {"model": args.model, "seed": args.seed, "source_chars": len(text), "expected": expected,
              "logician_renderer": "oh-my-pi-19.8.6-port",
              "reference_shape": upstream["shape"], "results": []}
    with tempfile.TemporaryDirectory(prefix="logician-snapcompact-compare-") as directory:
        root = Path(directory)
        # The same complete transcript must be in the images. The production builder
        # normally leaves edges in plain text; padding removes that advantage here.
        snapshot = build_archive([{"role": "user", "content": " " * EDGE_CHARS + text + " " * EDGE_CHARS}], root)
        native = []
        for reference in snapshot["images"]:
            raw, mime = ImageStore(root).read(reference)
            native.append({"mimeType": mime, "data": base64.b64encode(raw).decode(),
                           **({"detail": reference["detail"]} if reference.get("detail") else {})})
        with httpx2.Client(timeout=45, headers={
            "Authorization": "Bearer " + os.getenv("OPENAI_API_KEY", "local"),
        }) as client:
            for name, images in [("text", None), ("logician", native), ("oh-my-pi", upstream["images"])]:
                content = [{"type": "text", "text": QUESTION}]
                if images is None:
                    content.append({"type": "text", "text": text})
                else:
                    for image in images:
                        image_url = {"url": f"data:{image['mimeType']};base64,{image['data']}"}
                        if image.get("detail"):
                            image_url["detail"] = image["detail"]
                        content.append({"type": "image_url", "image_url": image_url})
                response = client.post(args.base_url.rstrip("/") + "/chat/completions", json={
                    "model": args.model, "messages": [{"role": "user", "content": content}],
                    "max_tokens": 512, "temperature": 0, "chat_template_kwargs": {"enable_thinking": False},
                })
                response.raise_for_status()
                body = response.json()
                answer = body["choices"][0]["message"].get("content") or ""
                result = {"case": name, "frames": len(images or []), "correct": score(answer, expected),
                          "total": len(expected), "answer": answer, "usage": body.get("usage")}
                report["results"].append(result)
                print(json.dumps(result), flush=True)
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
