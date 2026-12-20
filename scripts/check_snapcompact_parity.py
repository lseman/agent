"""Offline pixel/normalization parity against an explicitly installed upstream renderer."""

import argparse
import base64
import hashlib
import io
import json
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

from logician.snapcompact_native import render
from logician.snapcompact_text import normalize, renderable, resolve_shape


def pixels(encoded):
    image = Image.open(io.BytesIO(base64.b64decode(encoded))).convert("RGBA")
    return {"size": list(image.size), "rgba_sha256": hashlib.sha256(image.tobytes()).hexdigest()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference-renderer", required=True, type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    reference = args.reference_renderer.resolve()
    oracle = json.loads((Path(__file__).resolve().parents[1] / "tests/fixtures/snapcompact_upstream.json").read_text())
    cases = [(c["name"], c["text"]) for c in oracle["normalization"]]
    cases += [("multiple-pages", "NEEDLE=ab1234cd; parser: src/parse.py --empty=none. " * 900),
              ("cjk-heavy", "漢字文書の検証を続ける。" * 12),
              ("dim-page-boundary", "plain " + "\x0e" + "tool output; " * 2500 + "\x0f result")]
    results = []
    with tempfile.TemporaryDirectory(prefix="logician-parity-") as state:
        for name, text in cases:
            request = {"text": text, "model": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"}
            process = subprocess.run(["bun", str(reference)], input=json.dumps(request),
                                     cwd=reference.parent, text=True, capture_output=True, check=True, timeout=60)
            upstream = json.loads(process.stdout)
            shape = resolve_shape(text)
            error = None
            try:
                ported = render(renderable(normalize(text)), shape, state, 16)["frames"]
            except ValueError as exception:
                if upstream["images"]:
                    raise
                ported, error = [], str(exception)
            left, right = [pixels(data) for data in ported], [pixels(image["data"]) for image in upstream["images"]]
            result = {"case": name, "normalization_equal": normalize(text) == upstream["normalized"],
                      "pixels_equal": left == right, "frames": len(ported), "pixels": left}
            if error:
                result["matching_unrenderable_case"] = error
            results.append(result)
            print(json.dumps({k: v for k, v in result.items() if k != "pixels"}), flush=True)
    report = {"reference": "@oh-my-pi/snapcompact@19.8.6", "results": results,
              "all_equal": all(r["normalization_equal"] and r["pixels_equal"] for r in results)}
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n")
    if not report["all_equal"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
