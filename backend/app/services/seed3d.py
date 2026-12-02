"""Non-retrying paid submission and bounded read polling for Seed3D 3.0."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import logging
import re
from time import monotonic
from urllib.parse import urlsplit

import httpx

from backend.app.core.config import Settings, get_settings
from backend.app.core.logging import log_event
from backend.app.schemas.seed3d import (
    SEED3D_MESH_PORT,
    SEED3D_MODEL,
    resolve_seed3d_roles,
    seed3d_effective_parameters,
)

logger = logging.getLogger(__name__)


class Seed3DError(Exception):
    def __init__(self, code: str, message: str, *, stage: str = "provider_call",
                 request_id: str | None = None, provider_error_code: str | None = None):
        super().__init__(message)
        self.code = code
        self.stage = stage
        self.request_id = safe_identifier(request_id)
        self.provider_error_code = safe_identifier(provider_error_code)


@dataclass(frozen=True)
class Seed3DResult:
    provider_task_id: str
    file_url: str
    usage: dict
    request_id: str | None = None


def safe_identifier(value: object) -> str | None:
    return value if isinstance(value, str) and re.fullmatch(
        r"[A-Za-z0-9_.:-]{1,255}", value
    ) else None


def safe_usage(value: object) -> dict:
    if not isinstance(value, dict):
        return {}
    usage = {
        key: value[key] for key in ("completion_tokens", "total_tokens")
        if type(value.get(key)) is int and value[key] >= 0
    }
    details = value.get("completion_tokens_details")
    if isinstance(details, dict):
        filtered = {
            key: details[key] for key in ("geometry_tokens", "texture_tokens")
            if type(details.get(key)) is int and details[key] >= 0
        }
        if filtered:
            usage["completion_tokens_details"] = filtered
    return usage


def validate_reference_metadata(asset) -> None:
    mime = (asset.mime_type or "").lower()
    if mime not in {
        "image/jpeg", "image/png", "image/webp", "image/bmp", "image/tiff", "image/gif",
    }:
        raise Seed3DError("invalid_reference_type", "Seed3D requires JPEG, PNG, WebP, BMP, TIFF or GIF.", stage="validation")
    size = asset.size_bytes
    width, height = asset.metadata.get("width"), asset.metadata.get("height")
    if type(size) is not int or not 0 < size < 30 * 1024 * 1024:
        raise Seed3DError("invalid_reference_size", "Each reference image must be smaller than 30 MB with known size.", stage="validation")
    if any(type(value) is not int or not 300 <= value <= 6000 for value in (width, height)):
        raise Seed3DError("invalid_reference_dimensions", "Reference width and height must be known and between 300 and 6000 pixels.", stage="validation")
    if not 0.4 <= width / height <= 2.5:
        raise Seed3DError("invalid_reference_ratio", "Reference aspect ratio must be between 0.4 and 2.5.", stage="validation")


def build_seed3d_request(params: dict, urls: list[str], *, mesh_url: str | None = None) -> dict:
    roles = params.get("reference_image_roles", [])
    if not isinstance(roles, list) or len(roles) != len(urls):
        raise Seed3DError("invalid_reference_roles", "Reference images and view roles must match.", stage="validation")
    try:
        roles = resolve_seed3d_roles([str(i) for i in range(len(urls))], {
            str(i): role for i, role in enumerate(roles)
        })
    except ValueError as exc:
        raise Seed3DError("invalid_reference_roles", str(exc), stage="validation") from None
    try:
        options = seed3d_effective_parameters(params)
    except ValueError as exc:
        raise Seed3DError("invalid_parameters", str(exc), stage="validation") from None
    mode = options.pop("task_mode")
    if (mode == SEED3D_MESH_PORT) != bool(mesh_url):
        raise Seed3DError("invalid_mesh_input", "Only texture transfer requires a GLB mesh.", stage="validation")
    for url in [*urls, *([mesh_url] if mesh_url else [])]:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise Seed3DError("invalid_reference_url", "A private HTTPS reference URL is required.", stage="input_resolution")
        if parsed.hostname in {"localhost", "127.0.0.1", "::1"}:
            raise Seed3DError("invalid_reference_url", "Reference URL is not publicly reachable.", stage="input_resolution")
    content = [
        {"type": "image_url", "image_url": {"url": url}, "role": role}
        for url, role in zip(urls, roles, strict=True)
    ]
    if mesh_url:
        content.insert(0, {"type": "file_url", "file_url": {"url": mesh_url}, "role": SEED3D_MESH_PORT})
    else:
        options["texture"] = mode != "image_to_mesh"
    if "texture_resolution" in options:
        options["texture_resolution"] = options["texture_resolution"].lower()
    payload = {**options, "content": content}
    if len(json.dumps(payload).encode()) > 64 * 1024 * 1024:
        raise Seed3DError("request_too_large", "Seed3D request exceeds 64 MB.", stage="validation")
    return payload


class Seed3DClient:
    def __init__(self, settings: Settings | None = None, *, client: httpx.AsyncClient | None = None):
        self.settings = settings or get_settings()
        self.client = client

    async def generate(
        self, params: dict, urls: list[str], *,
        save_state: Callable[[dict], None],
        canceled: Callable[[], bool],
        context: dict | None = None,
        mesh_url: str | None = None,
    ) -> Seed3DResult:
        payload = build_seed3d_request(params, urls, mesh_url=mesh_url)
        if self.settings.ark_api_key is None:
            raise Seed3DError("configuration_missing", "Ark API key is not configured.", stage="configuration")
        client = self.client or httpx.AsyncClient(
            timeout=httpx.Timeout(self.settings.ark_timeout_seconds),
            transport=httpx.AsyncHTTPTransport(retries=0),
            limits=httpx.Limits(),
            follow_redirects=False,
        )
        started = monotonic()
        state = {"submission_status": "submitting"}

        def record(**changes):
            state.update(changes)
            save_state(dict(state))
            observed = state.get("last_observed_status")
            log_event(
                logger, "aigc.seed3d",
                outcome=(
                    "succeeded" if observed == "succeeded" else
                    "canceled" if observed == "cancelled" else
                    "failed" if observed in {"failed", "expired"} or state["submission_status"] in {"rejected", "unknown"} else
                    "started"
                ),
                phase="submission" if state["submission_status"] != "submitted" else "polling",
                provider_status=observed, submission_status=state["submission_status"],
                provider_task_id=state.get("provider_task_id"),
                request_id=state.get("request_id"),
                provider_error_code=state.get("provider_error_code"),
                model=SEED3D_MODEL, reference_count=len(urls),
                file_format=params["file_format"], geometry_quality=payload.get("geometry_quality"),
                texture_resolution=payload.get("texture_resolution"), task_mode=params.get("task_mode"),
                duration_ms=int((monotonic() - started) * 1000), **(context or {}),
            )

        def check_cancel():
            if canceled():
                raise Seed3DError("canceled", "Seed3D task was canceled locally.", stage="cancellation")

        headers = {"Authorization": f"Bearer {self.settings.ark_api_key.get_secret_value()}"}
        endpoint = self.settings.ark_base_url.rstrip("/") + "/contents/generations/tasks"
        try:
            async with asyncio.timeout(self.settings.ark_seed3d_timeout_seconds):
                check_cancel()
                record()
                try:
                    response = await client.post(
                        endpoint, json=payload, headers=headers,
                        timeout=self.settings.ark_timeout_seconds,
                    )
                    state.update(_response_identifiers(response))
                    if response.status_code >= 500:
                        raise Seed3DError("submission_unknown", "Submission result is unknown; do not automatically resubmit.", stage="submission")
                    if not response.is_success:
                        raise Seed3DError("submission_rejected", "Seed3D rejected the creation request.", stage="submission")
                    task_id = safe_identifier(response.json().get("id"))
                    if not task_id:
                        raise ValueError("missing task id")
                except asyncio.CancelledError:
                    record(submission_status="unknown")
                    raise
                except (httpx.HTTPError, ValueError, TypeError, AttributeError):
                    record(submission_status="unknown")
                    raise Seed3DError("submission_unknown", "Submission result is unknown; inspect the provider before retrying.", stage="submission") from None
                except Seed3DError as exc:
                    record(
                        submission_status="rejected" if exc.code == "submission_rejected" else "unknown",
                        last_observed_status=exc.code,
                    )
                    raise
                record(submission_status="submitted", provider_task_id=task_id, last_observed_status="queued")
                failures = 0
                while True:
                    check_cancel()
                    delay = self.settings.ark_seed3d_poll_interval_seconds
                    try:
                        response = await client.get(
                            f"{endpoint}/{task_id}", headers=headers,
                            timeout=self.settings.ark_timeout_seconds,
                        )
                    except httpx.TransportError:
                        failures += 1
                        if failures > 5:
                            raise Seed3DError("poll_failed", "Seed3D polling exceeded its network retry limit.") from None
                        await asyncio.sleep(min(30, delay * 2 ** (failures - 1)))
                        continue
                    state.update(_response_identifiers(response))
                    request_id = state.get("request_id")
                    if response.status_code in {429, 500, 502, 503, 504}:
                        failures += 1
                        if failures > 5:
                            raise Seed3DError("poll_failed", "Seed3D polling exceeded its retry limit.")
                        await asyncio.sleep(_retry_after(response, min(30, delay * 2 ** (failures - 1))))
                        continue
                    if not response.is_success:
                        raise Seed3DError("poll_rejected", f"Seed3D status query failed (HTTP {response.status_code}).")
                    failures = 0
                    try:
                        body = response.json()
                        status = body["status"]
                    except (ValueError, TypeError, KeyError):
                        raise Seed3DError("invalid_response", "Seed3D returned an invalid task response.") from None
                    if not isinstance(status, str) or status not in {"queued", "running", "cancelled", "succeeded", "failed", "expired"}:
                        raise Seed3DError("unknown_status", "Seed3D returned an unsupported task status.")
                    record(last_observed_status=status)
                    check_cancel()
                    if status == "succeeded":
                        content = body.get("content")
                        file_url = content.get("file_url") if isinstance(content, dict) else None
                        if not isinstance(file_url, str) or not file_url.startswith("https://"):
                            raise Seed3DError("missing_output", "Seed3D completed without a downloadable model.")
                        return Seed3DResult(task_id, file_url, safe_usage(body.get("usage")), request_id)
                    if status in {"failed", "cancelled", "expired"}:
                        raise Seed3DError(
                            "timeout" if status == "expired" else f"provider_{status}",
                            f"Seed3D task {status}.",
                        )
                    await asyncio.sleep(delay)
        except TimeoutError:
            if state["submission_status"] == "unknown":
                raise Seed3DError("submission_unknown", "Submission result is unknown; inspect the provider before retrying.", stage="submission") from None
            raise Seed3DError("timeout", "Seed3D generation timed out.") from None
        except Seed3DError as exc:
            exc.request_id = state.get("request_id")
            exc.provider_error_code = state.get("provider_error_code")
            log_event(
                logger, "aigc.seed3d", outcome="failed", phase=exc.stage,
                error_code=exc.code, request_id=exc.request_id,
                provider_error_code=exc.provider_error_code,
                provider_task_id=state.get("provider_task_id"),
                duration_ms=int((monotonic() - started) * 1000), **(context or {}),
            )
            raise
        finally:
            if self.client is None:
                await client.aclose()


def _response_identifiers(response: httpx.Response) -> dict:
    result = {}
    request_id = safe_identifier(
        response.headers.get("x-request-id") or response.headers.get("x-tt-logid")
    )
    if request_id:
        result["request_id"] = request_id
    try:
        body = response.json()
        error = body.get("error") if isinstance(body, dict) else None
        code = safe_identifier(error.get("code")) if isinstance(error, dict) else None
        if code:
            result["provider_error_code"] = code
    except ValueError:
        pass
    return result


def _retry_after(response: httpx.Response, fallback: float) -> float:
    value = response.headers.get("retry-after")
    if value:
        try:
            return max(0, float(value))
        except ValueError:
            try:
                return max(0, (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds())
            except (ValueError, TypeError, OverflowError):
                pass
    return fallback
