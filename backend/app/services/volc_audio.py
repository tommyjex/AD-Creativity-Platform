"""Non-streaming speech generation; references must be authorized by the caller."""

from __future__ import annotations

import asyncio
import base64
import json
import math
import re
import tempfile
import time
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Literal

import httpx
from PIL import Image

from backend.app.core.config import Settings, get_settings
from backend.app.core.logging import Outcome, emit_tls_only_event
from backend.app.schemas import ReferenceAssetKind
from backend.app.services.media_inspector import MediaInspection, MediaInspector

AUDIO_MODEL = "seed-audio-1.0"
REFERENCE_MAX_BYTES = 10 * 1024 * 1024
OUTPUT_MAX_BYTES = 30 * 1024 * 1024
_SAFE_ID = re.compile(r"[A-Za-z0-9._:-]{1,128}")
_ERROR_CODE = re.compile(r"[45][0-9]{7}")


@dataclass(frozen=True)
class VolcAudioReference:
    """Bytes read only after gateway asset authorization, never a proxy URL."""

    kind: Literal["audio", "image", "speaker"]
    content: bytes | None = field(default=None, repr=False)
    speaker: str | None = field(default=None, repr=False)


@dataclass(frozen=True)
class VolcAudioConfig:
    format: Literal["mp3", "wav"] = "mp3"
    sample_rate: int | None = None
    speech_rate: int = 0
    loudness_rate: int = 0
    pitch_rate: int = 0


@dataclass(frozen=True)
class VolcAudioRequest:
    text_prompt: str = field(repr=False)
    model: str = AUDIO_MODEL
    references: tuple[VolcAudioReference, ...] = field(default=(), repr=False)
    audio_config: VolcAudioConfig = field(default_factory=VolcAudioConfig)


@dataclass(frozen=True)
class VolcAudioResult:
    audio: str | None = field(default=None, repr=False)
    url: str | None = field(default=None, repr=False)
    duration: float | None = None
    original_duration: float | None = None
    request_id: str | None = None
    logid: str | None = None
    generation_duration_ms: float | None = None


class VolcAudioError(RuntimeError):
    """Stable diagnostics, with no upstream body, URL, headers or exception text."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        phase: str,
        status_code: int | None = None,
        provider_code: str | None = None,
        logid: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.phase = phase
        self.status_code = status_code
        self.provider_code = provider_code
        self.logid = logid

    @property
    def detail(self) -> str:
        return "; ".join(
            f"{key}={value}"
            for key, value in (
                ("phase", self.phase),
                ("reason", self.code),
                ("status_code", self.status_code),
                ("provider_code", self.provider_code),
                ("logid", self.logid),
            )
            if value is not None
        )


def audio_event(event: str, *, outcome: Outcome, **context: object) -> None:
    # The TLS-only sink filters structured keys; counts live in a safe JSON summary.
    summary = {
        key: context.pop(key) for key in ("reference_count", "mode") if key in context
    }
    emit_tls_only_event(
        event,
        outcome=outcome,
        output_text=json.dumps(summary),
        **context,
    )


def decode_audio(value: str, *, max_bytes: int = OUTPUT_MAX_BYTES) -> bytes:
    if not isinstance(value, str) or len(value) > 4 * ((max_bytes + 2) // 3):
        raise VolcAudioError(
            "invalid_audio_base64",
            "Audio payload is invalid or too large.",
            phase="decode",
        )
    try:
        content = base64.b64decode(value, validate=True)
    except (ValueError, UnicodeError):
        raise VolcAudioError(
            "invalid_audio_base64",
            "Audio payload is not valid Base64.",
            phase="decode",
        ) from None
    if not content or len(content) > max_bytes:
        raise VolcAudioError(
            "invalid_audio_base64",
            "Audio payload is empty or too large.",
            phase="decode",
        )
    return content


async def probe_audio(
    content: bytes, *, settings: Settings | None = None
) -> MediaInspection:
    """Probe the actual container without imposing upload-only size limits."""
    inspector = MediaInspector(settings)
    if not inspector.ffprobe_path:
        raise VolcAudioError(
            "audio_probe_unavailable",
            "FFprobe is required to validate audio.",
            phase="inspect",
        )
    process = None
    try:
        with tempfile.TemporaryDirectory(prefix="aigc-audio-") as directory:
            path = Path(directory) / "audio"
            path.write_bytes(content)
            process = await asyncio.create_subprocess_exec(
                inspector.ffprobe_path,
                "-v",
                "error",
                "-show_entries",
                "format=format_name,duration:stream=codec_type,codec_name,duration",
                "-of",
                "json",
                str(path),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout, _ = await asyncio.wait_for(
                    process.communicate(),
                    timeout=inspector.timeout_seconds,
                )
            finally:
                if process.returncode is None:
                    process.kill()
                    await process.communicate()
        if process.returncode != 0:
            raise ValueError
        payload = json.loads(stdout)
        format_data = payload["format"]
        container = format_data["format_name"]
        streams = payload["streams"]
        stream = next(item for item in streams if item.get("codec_type") == "audio")
        duration = float(stream.get("duration") or format_data.get("duration"))
        if (
            container not in {"mp3", "wav"}
            or not math.isfinite(duration)
            or duration <= 0
        ):
            raise ValueError
        return MediaInspection(
            kind=ReferenceAssetKind.AUDIO,
            mime_type="audio/mpeg" if container == "mp3" else "audio/wav",
            container=container,
            duration_seconds=duration,
            audio_codec=stream.get("codec_name"),
        )
    except asyncio.CancelledError:
        raise
    except (
        OSError,
        TimeoutError,
        ValueError,
        KeyError,
        TypeError,
        StopIteration,
        AttributeError,
    ):
        raise VolcAudioError(
            "invalid_audio_media",
            "Audio must be decodable MP3 or WAV.",
            phase="inspect",
        ) from None


class VolcAudioClient:
    endpoint = "https://openspeech.bytedance.com/api/v3/tts/create"

    def __init__(
        self,
        settings: Settings | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings or get_settings()
        self.transport = transport

    async def build_payload(self, request: VolcAudioRequest) -> dict[str, object]:
        def invalid(code: str, message: str) -> None:
            raise VolcAudioError(code, message, phase="validate")

        if request.model != AUDIO_MODEL:
            invalid("invalid_model", "Audio model must be seed-audio-1.0.")
        if not isinstance(request.text_prompt, str) or not request.text_prompt.strip():
            invalid("missing_prompt", "Audio text prompt is required.")
        if len(request.text_prompt) > 3000:
            invalid("prompt_too_long", "Audio text prompt exceeds 3000 characters.")
        config = request.audio_config
        if config.format not in {"mp3", "wav"}:
            invalid("invalid_format", "Audio output format must be MP3 or WAV.")
        rate = config.sample_rate
        if rate is None:
            rate = 44100 if config.format == "mp3" else 40000
        rates = {8000, 16000, 24000, 32000, 44100, 48000}
        if config.format == "wav":
            rates.add(40000)
        if type(rate) is not int or rate not in rates:
            invalid(
                "invalid_sample_rate",
                "Sample rate is unsupported for the audio format.",
            )
        for name, value, lower, upper in (
            ("speech_rate", config.speech_rate, -50, 100),
            ("loudness_rate", config.loudness_rate, -50, 100),
            ("pitch_rate", config.pitch_rate, -12, 12),
        ):
            if type(value) is not int or not lower <= value <= upper:
                invalid(
                    f"invalid_{name}", f"{name} must be between {lower} and {upper}."
                )
        images = sum(ref.kind == "image" for ref in request.references)
        if images and (images != 1 or len(request.references) != 1):
            invalid(
                "mixed_references", "Use one image without audio or speaker references."
            )
        if not images and len(request.references) > 3:
            invalid(
                "too_many_references",
                "At most three audio or speaker references are allowed.",
            )
        references: list[dict[str, str]] = []
        for reference in request.references:
            if reference.kind == "speaker":
                if (
                    reference.content is not None
                    or not isinstance(reference.speaker, str)
                    or not reference.speaker.strip()
                ):
                    invalid(
                        "invalid_speaker",
                        "Speaker references require only a nonempty speaker ID.",
                    )
                references.append({"speaker": reference.speaker})
                continue
            if (
                reference.kind not in {"audio", "image"}
                or reference.speaker is not None
            ):
                invalid(
                    "invalid_reference",
                    "Reference must contain exactly one supported source.",
                )
            content = reference.content
            if not isinstance(content, bytes) or not content:
                invalid("empty_reference", "Reference media is empty.")
            if len(content) > REFERENCE_MAX_BYTES:
                invalid("reference_too_large", "Each reference must not exceed 10 MB.")
            if reference.kind == "audio":
                media = await probe_audio(content, settings=self.settings)
                if media.duration_seconds is not None and media.duration_seconds > 30:
                    invalid(
                        "reference_too_long",
                        "Each reference audio must not exceed 30 seconds.",
                    )
            else:
                try:
                    with Image.open(BytesIO(content)) as image:
                        image.load()
                        if image.format not in {"JPEG", "PNG", "WEBP"}:
                            raise ValueError
                except (OSError, ValueError, Image.DecompressionBombError):
                    invalid(
                        "invalid_reference_image",
                        "Reference image must be JPEG, PNG or WebP.",
                    )
            references.append(
                {
                    f"{reference.kind}_data": base64.b64encode(content).decode("ascii"),
                }
            )
        payload: dict[str, object] = {
            "model": AUDIO_MODEL,
            "text_prompt": request.text_prompt,
            "audio_config": {
                "format": config.format,
                "sample_rate": rate,
                "speech_rate": config.speech_rate,
                "loudness_rate": config.loudness_rate,
                "pitch_rate": config.pitch_rate,
            },
            "enable_subtitle": False,
        }
        if references:
            payload["references"] = references
        return payload

    async def generate(
        self,
        request: VolcAudioRequest,
        *,
        request_id: str,
    ) -> VolcAudioResult:
        started = time.monotonic()
        status: int | None = None
        logid: str | None = None
        context = {
            "request_id": request_id if _safe_id(request_id) else None,
            "model": AUDIO_MODEL,
            "mode": (
                "text"
                if not request.references
                else "image"
                if request.references[0].kind == "image"
                else "audio"
            ),
            "reference_count": len(request.references),
            "phase": "generate",
        }
        audio_event("audio.generation", outcome="started", **context)
        try:
            key = self.settings.volc_audio_api_key
            if key is None or not key.get_secret_value().strip():
                raise VolcAudioError(
                    "missing_api_key",
                    "VOLC_AUDIO_API_KEY is not configured.",
                    phase="configure",
                )
            if not _safe_id(request_id):
                raise VolcAudioError(
                    "invalid_request_id",
                    "Audio request ID is invalid.",
                    phase="validate",
                )
            payload = await self.build_payload(request)
            timeout = float(self.settings.volc_audio_timeout_seconds)
            # Single POST, no redirects or retry: timeout may still incur provider cost.
            async with (
                asyncio.timeout(timeout),
                httpx.AsyncClient(
                    timeout=httpx.Timeout(timeout),
                    transport=self.transport,
                    follow_redirects=False,
                    trust_env=False,
                ) as client,
                client.stream(
                    "POST",
                    self.endpoint,
                    json=payload,
                    headers={
                        "X-Api-Key": key.get_secret_value(),
                        "X-Api-Request-Id": request_id,
                    },
                ) as response,
            ):
                status = response.status_code
                raw_logid = response.headers.get("X-Tt-Logid")
                logid = _safe_id(raw_logid)
                if logid and key.get_secret_value() in logid:
                    logid = None
                raw = bytearray()
                async for chunk in response.aiter_bytes():
                    raw.extend(chunk)
                    if len(raw) > OUTPUT_MAX_BYTES * 4 // 3 + 65536:
                        raise VolcAudioError(
                            "response_too_large",
                            "Audio response exceeds the size limit.",
                            phase="generate",
                        )
            try:
                body = json.loads(raw)
            except (ValueError, UnicodeError):
                body = None
            provider_code = str(body.get("code")) if isinstance(body, dict) else ""
            provider_code = (
                provider_code if _ERROR_CODE.fullmatch(provider_code) else None
            )
            if status != 200 or provider_code:
                code, message = _failure(status, provider_code)
                raise VolcAudioError(
                    code,
                    message,
                    phase="generate",
                    status_code=status,
                    provider_code=provider_code,
                    logid=logid,
                )
            if not isinstance(body, dict):
                raise VolcAudioError(
                    "invalid_response",
                    "Audio provider returned invalid JSON.",
                    phase="generate",
                )
            audio, url = body.get("audio"), body.get("url")
            if audio is not None and audio != "":
                decode_audio(audio)
                url = None
            elif not isinstance(url, str) or not url.strip():
                raise VolcAudioError(
                    "empty_audio_result",
                    "Audio provider returned no audio.",
                    phase="generate",
                )
            else:
                audio = None
            result = VolcAudioResult(
                audio=audio,
                url=url,
                duration=_duration(body.get("duration")),
                original_duration=_duration(body.get("original_duration")),
                request_id=request_id,
                logid=logid,
                generation_duration_ms=(time.monotonic() - started) * 1000,
            )
        except asyncio.CancelledError:
            audio_event(
                "audio.generation",
                outcome="canceled",
                **context,
                duration_ms=(time.monotonic() - started) * 1000,
            )
            raise
        except (TimeoutError, httpx.TimeoutException):
            error = VolcAudioError(
                "generation_timeout",
                "Audio generation timed out; provider outcome is unknown. Retry manually.",
                phase="generate",
            )
        except httpx.HTTPError:
            error = VolcAudioError(
                "network_error",
                "Audio request failed; provider outcome may be unknown.",
                phase="generate",
            )
        except VolcAudioError as exc:
            error = exc
        else:
            audio_event(
                "audio.generation",
                outcome="succeeded",
                **context,
                status_code=status,
                provider_request_id=logid,
                duration_ms=result.generation_duration_ms,
            )
            return result
        error.status_code = status
        error.logid = logid
        audio_event(
            "audio.generation",
            outcome="failed",
            **{**context, "phase": error.phase},
            status_code=status,
            provider_code=error.provider_code,
            provider_request_id=logid,
            error_code=error.code,
            duration_ms=(time.monotonic() - started) * 1000,
        )
        raise error from None


def _safe_id(value: object) -> str | None:
    return value if isinstance(value, str) and _SAFE_ID.fullmatch(value) else None


def _duration(value: object) -> float | None:
    if type(value) in {int, float} and math.isfinite(value) and value >= 0:
        return float(value)
    return None


def _failure(status: int | None, code: str | None) -> tuple[str, str]:
    if status in {401, 403}:
        return (
            "authentication_failed",
            "Audio provider authentication or access was denied.",
        )
    if status == 429:
        return "rate_limited", "Audio provider rate limit reached. Retry later."
    if (status is not None and status >= 500) or (code and code.startswith("5")):
        return "provider_unavailable", "Audio provider is temporarily unavailable."
    return "provider_rejected", "Audio provider rejected the request."
