"""Validated, normalized image attachments stored outside the conversation journal."""

import base64
import binascii
import hashlib
import io
import os
import re
import tempfile
import warnings
from pathlib import Path

MAX_SOURCE_BYTES = 16 * 1024 * 1024
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_BATCH_IMAGES = 4
MAX_CONTEXT_IMAGES = 16


class ImageStore:
    def __init__(self, state_dir):
        self.directory = Path(state_dir) / "attachments"

    def add_file(self, filename, workspace):
        path = Path(filename).expanduser()
        if not path.is_absolute():
            path = workspace / path
        if not path.is_file():
            raise ValueError(f"Image file not found: {path}")
        with path.open("rb") as stream:
            raw = stream.read(MAX_SOURCE_BYTES + 1)
        return self.add_bytes(raw, name=path.name)

    def add_base64(self, encoded, mime_type, *, name="MCP image"):
        if len(encoded) > (MAX_SOURCE_BYTES + 2) // 3 * 4:
            raise ValueError("Image exceeds the 16 MiB input limit")
        if mime_type not in {"image/png", "image/jpeg", "image/webp", "image/gif"}:
            raise ValueError(f"Unsupported image MIME type: {mime_type}")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError) as error:
            raise ValueError("Invalid base64 image data") from error
        return self.add_bytes(raw, name=name)

    def add_bytes(self, raw, *, name="image"):
        from PIL import Image, ImageOps, UnidentifiedImageError

        if not raw or len(raw) > MAX_SOURCE_BYTES:
            raise ValueError("Images must contain 1 byte to 16 MiB of data")
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(io.BytesIO(raw)) as source:
                    if source.format not in {"PNG", "JPEG", "WEBP", "GIF"}:
                        raise ValueError("Use a PNG, JPEG, WebP, or GIF image")
                    if source.width * source.height > 32_000_000:
                        raise ValueError("Image exceeds the 32-megapixel decode limit")
                    extension = "jpg" if source.format == "JPEG" else "png"
                    image = ImageOps.exif_transpose(source)
                    image = image.convert("RGB" if extension == "jpg" else "RGBA")
                    image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
                    while True:
                        buffer = io.BytesIO()
                        image.save(buffer, format="JPEG" if extension == "jpg" else "PNG", quality=90)
                        data = buffer.getvalue()
                        if len(data) <= MAX_IMAGE_BYTES:
                            break
                        image.thumbnail((max(1, int(image.width * .8)), max(1, int(image.height * .8))),
                                        Image.Resampling.LANCZOS)
                    width, height = image.size
        except (UnidentifiedImageError, OSError, SyntaxError, Image.DecompressionBombError,
                Image.DecompressionBombWarning) as error:
            raise ValueError(f"Invalid or unsupported image: {error}") from error
        digest = hashlib.sha256(data).hexdigest()
        identifier = f"{digest}.{extension}"
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = self.directory / identifier
        if not path.exists():
            with tempfile.NamedTemporaryFile(dir=self.directory, delete=False) as output:
                output.write(data)
                temporary = output.name
            os.replace(temporary, path)
        name = " ".join("".join(c if c.isprintable() else " " for c in str(name)).split())[:160]
        return {"id": identifier, "name": name,
                "mime_type": "image/jpeg" if extension == "jpg" else "image/png",
                "width": width, "height": height, "bytes": len(data)}

    def read(self, reference):
        identifier = reference.get("id")
        if not isinstance(identifier, str):
            raise ValueError("Invalid image attachment ID")  # noqa: TRY004 -- Invalid attachment data.
        match = re.fullmatch(r"([0-9a-f]{64})\.(png|jpg)", identifier or "")
        if not match:
            raise ValueError("Invalid image attachment ID")
        with (self.directory / identifier).open("rb") as stream:
            data = stream.read(MAX_IMAGE_BYTES + 1)
        if len(data) > MAX_IMAGE_BYTES or hashlib.sha256(data).hexdigest() != match[1]:
            raise ValueError("Image attachment is missing, corrupt, or oversized")
        return data, "image/png" if match[2] == "png" else "image/jpeg"

    def normalize(self, references, workspace):
        if not isinstance(references, list) or len(references) > MAX_BATCH_IMAGES:
            raise ValueError("Attach at most four images per message")
        normalized = []
        for reference in references:
            if not isinstance(reference, dict):
                raise ValueError("Image references must be objects containing path or id")  # noqa: TRY004
            if set(reference) - {"path", "id", "name", "mime_type", "width", "height", "bytes"}:
                raise ValueError("Unknown image reference field")
            if ("path" in reference) == ("id" in reference):
                raise ValueError("Image references need exactly one of path or id")
            if "path" in reference:
                if not isinstance(reference["path"], str):
                    raise ValueError("Image path must be text")
                normalized.append(self.add_file(reference["path"], workspace))
            else:
                from PIL import Image, UnidentifiedImageError

                data, mime_type = self.read(reference)
                name = reference.get("name", "attachment")
                if not isinstance(name, str):
                    raise ValueError("Image attachment name must be text")
                try:
                    with Image.open(io.BytesIO(data)) as image:
                        if image.format != ("PNG" if mime_type == "image/png" else "JPEG"):
                            raise ValueError("Image attachment format does not match its ID")
                        width, height = image.size
                except (UnidentifiedImageError, OSError) as error:
                    raise ValueError("Invalid stored image attachment") from error
                normalized.append({"id": reference["id"], "name": name, "mime_type": mime_type,
                                   "width": width, "height": height, "bytes": len(data)})
        return normalized

    def request_messages(self, messages):
        result, count = [], 0
        for message in messages:
            copy = {key: value for key, value in message.items() if key != "images"}
            if references := message.get("images"):
                if message["role"] != "user":
                    raise ValueError("Images must be carried by a user observation")
                count += len(references)
                if count > MAX_CONTEXT_IMAGES:
                    raise ValueError("Active context contains more than 16 images; edit the context file to remove older images")
                content = [{"type": "text", "text": str(message.get("content") or "Image observation")}]
                for reference in references:
                    data, mime_type = self.read(reference)
                    content.append({"type": "text", "text": "Image: " + reference.get("name", "attachment")})
                    content.append({"type": "image_url", "image_url": {
                        "url": f"data:{mime_type};base64," + base64.b64encode(data).decode(),
                    }})
                copy["content"] = content
            result.append(copy)
        return result
