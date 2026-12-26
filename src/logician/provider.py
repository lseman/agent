"""Direct chat-completions HTTP and SSE handling, without a model-provider SDK."""

import asyncio
import json
import math
import re
import time
from contextlib import asynccontextmanager, nullcontext
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

import httpx2

from .context import check_budget, prompt_budget
from .images import ImageStore
from .legroom import load as load_legroom
from .messages import AssistantMessage, ToolCall


@dataclass(slots=True)
class _StreamingCall:
    id: str = ""
    name: str = ""
    arguments: list[str] = field(default_factory=list)

    def finish(self) -> ToolCall:
        return {"id": self.id, "type": "function",
                "function": {"name": self.name, "arguments": "".join(self.arguments)}}


class RequestError(RuntimeError):
    def context_overflow(self):
        if self.status not in (400, 413, 422):
            return False
        body = str(self).lower()
        return not re.search(r"rate limit|too many requests|throttl", body) and bool(re.search(
            r"context_length_exceeded|prompt (?:is )?too long|maximum context length|"
            r"context (?:length|window) (?:has been |is )?exceeded|"
            r"exceeds (?:the )?(?:available |model's )?context (?:size|window|length)", body))

    def __init__(self, status, body):
        self.status = status
        super().__init__(f"Model HTTP {status}: {body}")


async def events(response):
    """Decode SSE records, including comments, CRLF, and multiline data fields."""
    parts = []
    size = 0
    async for line in response.aiter_lines():
        if not line:
            if parts:
                yield "\n".join(parts)
            parts, size = [], 0
        elif line.startswith("data:"):
            value = line[5:].removeprefix(" ")
            size += len(value.encode())
            if size > 1024 * 1024:
                raise RuntimeError("Model stream event exceeds 1 MiB")
            parts.append(value)


class Provider:
    def __init__(self, config):
        self.base_url = config.base_url.rstrip("/")
        self.url = config.base_url.rstrip("/") + "/chat/completions"
        self.request_max_retries = getattr(config, "request_max_retries", 2)
        self.retry_budget_s = getattr(config, "retry_budget_s", 30)
        self.stream_idle_timeout_s = getattr(config, "stream_idle_timeout_s", 120)
        self.metrics = {}
        self.legroom_path = getattr(config, "legroom_path", None)
        self.legroom_source = None
        self.set_legroom(getattr(config, "legroom", False))
        headers = {"Accept": "text/event-stream"}
        if config.api_key:
            headers["Authorization"] = f"Bearer {config.api_key}"
        self.client = httpx2.AsyncClient(
            headers=headers,
            timeout=httpx2.Timeout(self.stream_idle_timeout_s, connect=10),
        )
        self.model = config.model
        self.reasoning_effort = getattr(config, "reasoning_effort", None)
        self.context_limit = getattr(config, "context_window", None)
        self._adaptive = (getattr(config, "subagents", False)
                          and getattr(config, "subagent_scheduling", "auto") == "auto")
        self.total_slots = None
        self._slots = None
        self.trace = None
        self._trace_request = None
        self._trace_started = 0
        self.image_store = ImageStore(config.state_dir) if getattr(config, "state_dir", None) else None

    def set_legroom(self, enabled):
        """Switch compression between requests without reconnecting the provider."""
        self.legroom_source = None
        integration = None
        if enabled:
            try:
                compress, config_class = load_legroom(self.legroom_path)
            except (ImportError, AttributeError, ValueError) as error:
                raise ValueError(
                    f"Legroom is enabled but unavailable ({error}). Check legroom_path or install 'logician[legroom]' "
                    "(uv sync --extra legroom from this checkout), or use --no-legroom."
                ) from error
            self.legroom_source = (str(self.legroom_path) if self.legroom_path is not None
                                   else "installed package")
            # This provider has no CCR retrieval tool; retain inline evidence.
            integration = (compress, config_class(
                ccr_enabled=False, read_lifecycle_enabled=False, strict=True,
            ))
        self._legroom = integration
        self.metrics.pop("legroom", None)

    async def catalog(self, timeout=10):
        response = await self.client.get(self.base_url + "/models", timeout=timeout)
        response.raise_for_status()
        data = response.json()["data"]
        if not isinstance(data, list):
            raise TypeError("Invalid model catalog")
        return [item for item in data if isinstance(item, dict) and isinstance(item.get("id"), str)]

    async def models(self):
        return sorted({item["id"] for item in await self.catalog()})

    async def initialize(self, *, catalog=None):
        """Discover served context and optional inference capacity in one probe."""
        self.supports_vision = None
        if self.context_limit and not self._adaptive:
            return
        root = self.base_url.removesuffix("/v1")
        try:
            response = await self.client.get(root + "/props", params={"model": self.model}, timeout=3)
            if response.status_code == 200:
                properties = response.json()
                slots = properties.get("total_slots")
                if self._adaptive and type(slots) is int and slots > 0:
                    self.total_slots = slots
                    self._slots = asyncio.Semaphore(slots)
                modalities = properties.get("modalities", {})
                if isinstance(modalities, dict) and type(modalities.get("vision")) is bool:
                    self.supports_vision = modalities["vision"]
                settings = properties.get("default_generation_settings", {})
                limit = settings.get("n_ctx")
                if not self.context_limit and type(limit) is int and limit > 0:
                    self.context_limit = limit
                    return
        except (httpx2.HTTPError, ValueError, TypeError, AttributeError):
            pass
        if self.context_limit:
            return
        try:
            if catalog is None:
                catalog = await self.catalog(timeout=3)
            for model in catalog:
                if model["id"] == self.model:
                    limit = model.get("meta", {}).get("n_ctx")
                    if type(limit) is int and limit > 0:
                        self.context_limit = limit
                        return
        except (httpx2.HTTPError, ValueError, TypeError, AttributeError, KeyError):
            pass

    def inherit_capacity(self, parent):
        """Same-model children share inference permits, never clients or metrics."""
        self.context_limit = parent.context_limit
        self.supports_vision = getattr(parent, "supports_vision", None)
        self.total_slots = parent.total_slots
        self._slots = parent._slots

    @asynccontextmanager
    async def _response(self, payload, emit):
        # Retry connection failures and transient HTTP statuses before consuming any output.
        # Once streaming starts, never replay a request that may already have produced tool calls.
        waited = 0
        for attempt in range(self.request_max_retries + 1):
            # Only hold capacity during a request, never during backoff or tool work.
            async with self._slots or nullcontext():
                self._trace_started = time.monotonic()
                if self.trace:
                    self._trace_request = self.trace.request(payload, endpoint=self.url, settings={
                        "attempt": attempt + 1, "request_max_retries": self.request_max_retries,
                        "retry_budget_s": self.retry_budget_s, "stream_idle_timeout_s": self.stream_idle_timeout_s,
                    })
                emit("connection", state="connecting", attempt=attempt + 1,
                     max_attempts=self.request_max_retries + 1)
                request = self.client.build_request("POST", self.url, json=payload)
                try:
                    response = await self.client.send(request, stream=True)
                except (httpx2.ConnectError, httpx2.ConnectTimeout) as error:
                    if attempt == self.request_max_retries:
                        raise httpx2.ConnectError(
                            f"Cannot reach the model server after {attempt + 1} attempt(s). "
                            "Check base_url, your connection, and whether the server is running; then try again.",
                            request=request,
                        ) from error
                    self._finish_trace(status="connection_error", error_type=type(error).__name__)
                    delay, reason = 0.5 * (attempt + 1), "Connection failed"
                except httpx2.TimeoutException as error:
                    raise httpx2.TimeoutException(
                        "Timed out waiting for model response headers. The request was not retried. "
                        "Check the server and stream_idle_timeout_s; then try again.", request=request,
                    ) from error
                else:
                    try:
                        if response.status_code not in {429, 500, 502, 503, 504} or attempt == self.request_max_retries:
                            await self._check_response(response)
                            emit("connection", state="waiting", attempt=attempt + 1,
                                 max_attempts=self.request_max_retries + 1)
                            yield response
                            return
                        delay = retry_delay(response.headers.get("retry-after"), 0.5 * (attempt + 1))
                        reason = f"Model HTTP {response.status_code}"
                        self._finish_trace(status="http_error", http_status=response.status_code)
                    finally:
                        await response.aclose()
            waited = await self._retry(emit, attempt, waited, delay, reason)

    @staticmethod
    async def _check_response(response):
        if response.status_code != 200:
            body = b""
            async for part in response.aiter_bytes():
                body += part[:4096 - len(body)]
                if len(body) >= 4096:
                    break
            hint = ("Check your API key and server permissions." if response.status_code in {401, 403}
                    else "Check base_url and the configured model." if response.status_code == 404
                    else "The server is rate limiting requests; try again later." if response.status_code == 429
                    else "Check the model server and try again.")
            raise RequestError(response.status_code, body.decode(errors="replace") + " · " + hint)
        if "text/event-stream" not in response.headers.get("content-type", ""):
            raise RuntimeError("Model server did not return a text/event-stream response")

    async def _retry(self, emit, attempt, waited, delay, reason):
        if waited + delay > self.retry_budget_s:
            raise RuntimeError(
                f"{reason}. Retry wait budget ({self.retry_budget_s:g}s) exhausted. "
                "Check the server or increase retry_budget_s, then try again."
            )
        emit("connection", state="retrying", attempt=attempt + 2,
             max_attempts=self.request_max_retries + 1, delay_seconds=delay, reason=reason)
        await asyncio.sleep(delay)
        return waited + delay

    async def _stream_events(self, response):
        iterator = events(response)
        try:
            while True:
                try:
                    # Heartbeats alone must not keep a stalled response alive forever.
                    async with asyncio.timeout(self.stream_idle_timeout_s):
                        data = await anext(iterator)
                except StopAsyncIteration:
                    return
                except (TimeoutError, httpx2.ReadTimeout) as error:
                    raise httpx2.ReadTimeout(
                        f"No model data for {self.stream_idle_timeout_s:g}s. The response was not retried. "
                        "Check the server or increase stream_idle_timeout_s; send another message to continue.",
                    ) from error
                except (httpx2.ReadError, httpx2.RemoteProtocolError) as error:
                    raise httpx2.ReadError(
                        "The model connection dropped while streaming. The response was not retried. "
                        "Check the server and connection; send another message to continue.",
                    ) from error
                yield data
        finally:
            await iterator.aclose()

    def _finish_trace(self, *, status, **data):
        if self.trace:
            self.trace.finish(self._trace_request, status=status,
                              elapsed_seconds=time.monotonic() - self._trace_started, **data)

    async def complete(self, messages, tools, emit) -> AssistantMessage:
        self._trace_request = None
        if not self.trace:
            return await self._complete(messages, tools, emit)
        partial = {}

        def observed(event, **data):
            if event in {"text", "reasoning"}:
                partial[event] = (partial.get(event, "") + data.get("text", ""))[-32768:]
            elif event in {"connection", "usage"}:
                self.trace.record("event", request_id=self._trace_request, event=event, data=data)
            emit(event, **data)

        try:
            message = await self._complete(messages, tools, observed)
        except asyncio.CancelledError:
            self._finish_trace(status="cancelled", partial_output=partial)
            raise
        except Exception as error:
            self._finish_trace(status="error", error_type=type(error).__name__,
                               http_status=getattr(error, "status", None), error=str(error)[:4096],
                               partial_output=partial)
            raise
        self._finish_trace(status="ok", message=message, metrics=self.metrics)
        return message

    async def _complete(self, messages, tools, emit) -> AssistantMessage:
        self.metrics = {"context_limit": self.context_limit, "cached_tokens": None}
        if self._legroom is not None:
            compressor, config = self._legroom
            result = await asyncio.to_thread(
                compressor, deepcopy(messages), model=self.model, config=config,
            )
            messages = result.messages
            self.metrics["legroom"] = {
                "tokens_before": result.tokens_before, "tokens_after": result.tokens_after,
                "tokens_saved": result.tokens_saved, "warnings": result.warnings,
            }
        if self.context_limit:
            check_budget(messages, tools, self.context_limit)
        if any(message.get("images") for message in messages):
            if self.image_store is None:
                raise ValueError("Image requests require a configured state directory")
            messages = self.image_store.request_messages(messages)
        payload = {
            "model": self.model, "messages": messages, "stream": True,
            "stream_options": {"include_usage": True},
        }
        if self.context_limit:
            payload["max_tokens"] = self.context_limit - prompt_budget(self.context_limit)
        if self.reasoning_effort and self.reasoning_effort != "default":
            payload["reasoning_effort"] = self.reasoning_effort
        if tools:
            payload["tools"] = tools
        content, reasoning = [], []
        calls: dict[int, _StreamingCall] = {}
        finish, done = None, False
        async with self._response(payload, emit) as response:
            async for data in self._stream_events(response):
                if data == "[DONE]":
                    done = True
                    break
                try:
                    chunk = json.loads(data)
                    if not isinstance(chunk, dict):
                        raise TypeError("expected an object")
                    if "error" in chunk:
                        raise RuntimeError(f"Model server error: {chunk['error']}")
                    if usage := chunk.get("usage"):
                        counts = [usage.get(key) for key in ("prompt_tokens", "completion_tokens")]
                        if all(type(value) is int and value >= 0 for value in counts):
                            self.metrics["context_tokens"] = sum(counts)
                        details = usage.get("prompt_tokens_details")
                        cached = details.get("cached_tokens") if isinstance(details, dict) else None
                        self.metrics["cached_tokens"] = cached if type(cached) is int and cached >= 0 else None
                        emit("usage", **usage)
                    if timings := chunk.get("timings"):
                        rate = timings.get("predicted_per_second")
                        if isinstance(rate, (int, float)) and rate >= 0:
                            self.metrics["tokens_per_second"] = rate
                    choices = chunk.get("choices", [])
                    if not choices:
                        continue
                    choice = choices[0]
                    finish = choice.get("finish_reason") or finish
                    delta = choice.get("delta") or {}
                    if thought := delta.get("reasoning_content") or delta.get("reasoning"):
                        if not isinstance(thought, str):
                            raise ValueError("reasoning content must be text")
                        reasoning.append(thought)
                        emit("reasoning", text=thought)
                    if text := delta.get("content"):
                        if not isinstance(text, str):
                            raise ValueError("content must be text")
                        content.append(text)
                        emit("text", text=text)
                    for fragment in delta.get("tool_calls") or []:
                        self._merge(calls, fragment)
                except (ValueError, TypeError, KeyError, AttributeError) as error:
                    raise RuntimeError(f"Malformed model stream: {error}") from error
        if not done or finish not in {"stop", "tool_calls"}:
            reason = finish if done else "connection ended before [DONE]"
            raise RuntimeError(f"Incomplete model response ({reason}). The response was not retried; "
                               "check the server and send another message to continue.")
        message: AssistantMessage = {"role": "assistant", "content": "".join(content) or None}
        if reasoning:
            message["reasoning_content"] = "".join(reasoning)
        if calls:
            message["tool_calls"] = [calls[index].finish() for index in sorted(calls)]
            ids = [call["id"] for call in message["tool_calls"]]
            if any(not value for value in ids) or len(set(ids)) != len(ids):
                raise RuntimeError("Provider returned missing or duplicate tool call IDs")
            if any(not call["function"]["name"] for call in message["tool_calls"]):
                raise RuntimeError("Provider returned a tool call without a name")
        elif finish == "tool_calls":
            raise RuntimeError("Provider finished with tool_calls but returned no tools")
        elif not (message["content"] or "").strip():
            raise RuntimeError("Model returned no answer or tool calls. Retry the request.")
        return message

    @staticmethod
    def _merge(calls: dict[int, _StreamingCall], fragment):
        index = fragment["index"]
        if isinstance(index, bool) or not isinstance(index, int) or index < 0:
            raise ValueError("tool index must be a nonnegative integer")
        if index not in calls:
            calls[index] = _StreamingCall()
        call = calls[index]
        if fragment.get("id"):
            call.id += fragment["id"]
        function = fragment.get("function") or {}
        if name := function.get("name"):
            call.name += name
        if arguments := function.get("arguments"):
            if not isinstance(arguments, str):
                raise ValueError("tool arguments must be text")
            call.arguments.append(arguments)

    async def close(self):
        await self.client.aclose()


def retry_delay(value, fallback):
    """Honor Retry-After seconds or an HTTP date; invalid values use bounded backoff."""
    if value is not None:
        try:
            seconds = float(value)
        except ValueError:
            try:
                date = parsedate_to_datetime(value)
                seconds = (date - datetime.now(UTC)).total_seconds()
            except (ValueError, TypeError, OverflowError):
                return fallback
        if math.isfinite(seconds):
            return max(0, seconds)
    return fallback
