"""Bounded, provider-independent preparation of one logical 3D asset.

Use ``with prepare_model3d(stream, model_format=...) as asset`` or
``async with download_model3d(url, model_format=...) as asset``. Upload the
unique paths in primary/archive/preview *inside* the context; all temporary
files are removed on exit, including errors and cancellation. Descriptors use
actual storage formats, not the requested model format. This module performs
no repository writes, object uploads, image decoding or provider API calls.

Non-GLB sniffing establishes the file family, not full CAD/mesh validity.
GLB validation is structural, not a renderer compatibility guarantee.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import math
import re
import stat
import struct
import tempfile
import unicodedata
import zipfile
import zlib
from collections.abc import AsyncIterator, Collection, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import BinaryIO

import httpx

from backend.app.services.video_subtitle_grounding_media import validate_public_https_url
from backend.app.core.logging import emit_tls_only_event


MIME_TYPES = {
    "glb": "model/gltf-binary",
    "fbx": "application/octet-stream",
    "obj": "model/obj",
    "3mf": "model/3mf",
    "usd": "model/vnd.usd",
    "usdz": "model/vnd.usdz+zip",
    "stl": "model/stl",
    "zip": "application/zip",
}
MODEL_FORMATS = frozenset(MIME_TYPES) - {"zip"}
SUPPORTED_GLB_EXTENSIONS = frozenset({
    "KHR_materials_unlit", "KHR_materials_clearcoat", "KHR_materials_dispersion",
    "KHR_materials_ior", "KHR_materials_sheen", "KHR_materials_specular",
    "KHR_materials_transmission", "KHR_materials_iridescence", "KHR_materials_anisotropy",
    "KHR_materials_volume", "KHR_materials_emissive_strength", "KHR_texture_transform",
    "KHR_mesh_quantization", "KHR_lights_punctual", "EXT_texture_webp", "EXT_mesh_gpu_instancing",
})
_COMPRESSED_GLB_EXTENSIONS = frozenset({
    "KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_texture_basisu",
})
_JSON_CHUNK = 0x4E4F534A
_BIN_CHUNK = 0x004E4942
_OBJ_PRIMITIVE = re.compile(rb"(?m)^(?:f|l|p)[ \t]+-?\d")
_OBJ_SNIFF_LINE_BYTES = 64 * 1024


def model3d_event(event: str, *, outcome: str, **context: object) -> None:
    """Observability must neither leak provider payloads nor affect persistence."""
    summary = {
        key: context.pop(key) for key in (
            "model_format", "geometry_quality", "texture_resolution", "reference_count",
            "provider_task_id", "size_bytes",
        ) if key in context
    }
    try:
        emit_tls_only_event(event, outcome=outcome, output_text=json.dumps(summary), **context)
    except Exception:
        pass


class Model3DAssetError(ValueError):
    """A sanitized persistence failure; ``code`` is stable for callers."""

    stage = "persistence"

    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)


@dataclass(frozen=True)
class Model3DLimits:
    max_file_bytes: int = 512 * 1024 * 1024
    max_expanded_bytes: int = 2 * 1024 * 1024 * 1024
    max_entries: int = 2048
    chunk_bytes: int = 64 * 1024
    max_glb_json_bytes: int = 16 * 1024 * 1024

    def __post_init__(self) -> None:
        for value in vars(self).values():
            if type(value) is not int or value <= 0:
                raise ValueError("3D resource limits must be positive integers")


@dataclass(frozen=True)
class Model3DFile:
    path: Path
    storage_format: str
    mime_type: str
    size_bytes: int
    sha256: str


@dataclass(frozen=True)
class ArchiveEntry:
    name: str
    size_bytes: int
    compressed_bytes: int
    is_directory: bool


@dataclass(frozen=True)
class GLBValidation:
    preview_available: bool
    preview_unavailable_reason: str | None
    required_extensions: tuple[str, ...]
    mesh_count: int | None = None
    face_count: int | None = None


@dataclass(frozen=True)
class PreparedModel3D:
    model_format: str
    primary: Model3DFile
    archive: Model3DFile | None
    preview: Model3DFile | None
    preview_unavailable_reason: str | None
    archive_entries: tuple[ArchiveEntry, ...] = ()
    glb_validation: GLBValidation | None = None


def _error(code: str, message: str) -> Model3DAssetError:
    return Model3DAssetError(code, message)


def _check_format(model_format: str) -> None:
    if model_format not in MODEL_FORMATS:
        raise _error("unsupported_format", "Unsupported requested 3D model format")


def _describe(path: Path, storage_format: str, limits: Model3DLimits) -> Model3DFile:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as source:
        while chunk := source.read(limits.chunk_bytes):
            size += len(chunk)
            if size > limits.max_file_bytes:
                raise _error("file_limit", "3D file exceeds the single-file limit")
            digest.update(chunk)
    if not size:
        raise _error("empty_file", "3D result is empty")
    return Model3DFile(path, storage_format, MIME_TYPES[storage_format], size, digest.hexdigest())


def _write_chunk(destination: BinaryIO, chunk: bytes, size: int, limits: Model3DLimits) -> int:
    size += len(chunk)
    if size > limits.max_file_bytes:
        raise _error("file_limit", "3D download exceeds the compressed/single-file limit")
    destination.write(chunk)
    return size


@contextmanager
def prepare_model3d(
    source: BinaryIO,
    *,
    model_format: str,
    limits: Model3DLimits = Model3DLimits(),
    temp_dir: str | Path | None = None,
    supported_glb_extensions: Collection[str] = SUPPORTED_GLB_EXTENSIONS,
) -> Iterator[PreparedModel3D]:
    """Read from the stream's current position; do not close the caller's stream."""
    _check_format(model_format)
    with tempfile.TemporaryDirectory(prefix="model3d-", dir=temp_dir) as directory:
        root = Path(directory)
        path = root / "source"
        size = 0
        with path.open("xb") as destination:
            while chunk := source.read(limits.chunk_bytes):
                size = _write_chunk(destination, chunk, size, limits)
        yield _prepare(path, root, model_format, limits, supported_glb_extensions)


@asynccontextmanager
async def download_model3d(
    url: str,
    *,
    model_format: str,
    limits: Model3DLimits = Model3DLimits(),
    timeout_seconds: float = 300,
    temp_dir: str | Path | None = None,
    supported_glb_extensions: Collection[str] = SUPPORTED_GLB_EXTENSIONS,
    transport: httpx.AsyncBaseTransport | None = None,
) -> AsyncIterator[PreparedModel3D]:
    """Stream HTTPS with existing public-host/DNS checks on every redirect.

    No retry, cookies, provider credentials, MIME trust or unbounded response
    buffering. HTTP content encoding is refused so limits apply to wire bytes.
    The timeout covers transfer, not the caller's subsequent object uploads.
    """
    _check_format(model_format)
    if not math.isfinite(timeout_seconds) or timeout_seconds <= 0:
        raise ValueError("3D download timeout must be positive and finite")

    async def validate_request(request: httpx.Request) -> None:
        try:
            await validate_public_https_url(str(request.url))
        except ValueError:
            raise _error("unsafe_url", "3D download requires a public HTTPS URL") from None

    with tempfile.TemporaryDirectory(prefix="model3d-", dir=temp_dir) as directory:
        root = Path(directory)
        path = root / "source"
        try:
            async with asyncio.timeout(timeout_seconds):
                async with httpx.AsyncClient(
                    timeout=timeout_seconds,
                    follow_redirects=True,
                    max_redirects=3,
                    trust_env=False,
                    transport=transport,
                    headers={"Accept-Encoding": "identity"},
                    event_hooks={"request": [validate_request]},
                ) as client:
                    async with client.stream("GET", url) as response:
                        response.raise_for_status()
                        if response.headers.get("content-encoding", "identity").lower() != "identity":
                            raise _error("http_encoding", "Encoded 3D download is not supported")
                        declared = response.headers.get("content-length")
                        if declared is not None:
                            if not re.fullmatch(r"[0-9]+", declared):
                                raise _error("invalid_length", "Invalid 3D download content length")
                            if len(declared) > 20 or int(declared) > limits.max_file_bytes:
                                raise _error("file_limit", "3D download exceeds the file limit")
                        size = 0
                        with path.open("xb") as destination:
                            async for chunk in response.aiter_raw(chunk_size=limits.chunk_bytes):
                                size = _write_chunk(destination, chunk, size, limits)
                        if declared is not None and size != int(declared):
                            raise _error("invalid_length", "Incomplete 3D download")
        except (httpx.HTTPError, TimeoutError):
            raise _error("download_failed", "3D result download failed or timed out") from None
        # Keep decompression off the event loop, but drain it before temp cleanup.
        preparation = asyncio.create_task(asyncio.to_thread(
            _prepare, path, root, model_format, limits, supported_glb_extensions,
        ))
        yield await drain_model3d_worker(preparation)


async def drain_model3d_worker(task: asyncio.Task):
    """Cancellation waits for a blocking storage/file worker, even if repeated."""
    canceled = False
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            canceled = True
        except Exception:
            if canceled:
                raise asyncio.CancelledError from None
            raise
    if canceled:
        if not task.cancelled():
            task.exception()
        raise asyncio.CancelledError
    return task.result()


def _strict_object(pairs: list[tuple[str, object]]) -> dict:
    result: dict = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _invalid_constant(value: str) -> None:
    raise ValueError("non-finite JSON constant")


def _uint(value: object) -> bool:
    return type(value) is int and value >= 0


def validate_glb(
    path: Path,
    *,
    limits: Model3DLimits = Model3DLimits(),
    supported_extensions: Collection[str] = SUPPORTED_GLB_EXTENSIONS,
) -> GLBValidation:
    """Validate bounded GLB v2 framing, JSON, buffers and buffer-view ranges."""
    size = path.stat().st_size
    if size > limits.max_file_bytes:
        raise _error("file_limit", "GLB exceeds the single-file limit")
    invalid = lambda: _error("invalid_glb", "Invalid GLB structure or resource bounds")
    document = None
    bin_size = None
    with path.open("rb") as source:
        header = source.read(12)
        if len(header) != 12:
            raise invalid()
        magic, version, length = struct.unpack("<4sII", header)
        if magic != b"glTF" or version != 2 or length != size:
            raise invalid()
        index = 0
        while source.tell() < size:
            header = source.read(8)
            if len(header) != 8:
                raise invalid()
            length, kind = struct.unpack("<II", header)
            if length % 4 or source.tell() + length > size:
                raise invalid()
            if index == 0 and kind != _JSON_CHUNK:
                raise invalid()
            if kind == _JSON_CHUNK:
                if index != 0 or length == 0:
                    raise invalid()
                if length > limits.max_glb_json_bytes:
                    raise _error("json_limit", "GLB JSON exceeds the metadata limit")
                try:
                    document = json.loads(
                        source.read(length).decode("utf-8"),
                        object_pairs_hook=_strict_object,
                        parse_constant=_invalid_constant,
                    )
                except (ValueError, RecursionError):
                    raise invalid() from None
            else:
                if kind == _BIN_CHUNK:
                    if index != 1 or bin_size is not None:
                        raise invalid()
                    bin_size = length
                source.seek(length, 1)
            index += 1
    if not isinstance(document, dict):
        raise invalid()
    asset = document.get("asset")
    if not isinstance(asset, dict) or asset.get("version") != "2.0":
        raise invalid()
    buffers = document.get("buffers", [])
    views = document.get("bufferViews", [])
    images = document.get("images", [])
    required = document.get("extensionsRequired", [])
    used = document.get("extensionsUsed", [])
    if not all(isinstance(value, list) for value in (buffers, views, images, required, used)):
        raise invalid()
    if any(not isinstance(value, str) for value in [*required, *used]):
        raise invalid()
    for index, buffer in enumerate(buffers):
        if not isinstance(buffer, dict) or not _uint(buffer.get("byteLength")):
            raise invalid()
        if "uri" not in buffer:
            if index != 0 or bin_size is None or not 0 <= bin_size - buffer["byteLength"] <= 3:
                raise invalid()
        elif isinstance(buffer["uri"], str) and buffer["uri"].startswith("data:"):
            if len(_data_uri_bytes(buffer["uri"])) != buffer["byteLength"]:
                raise invalid()
    if bin_size is not None and (not buffers or "uri" in buffers[0]):
        raise invalid()
    for view in views:
        if not isinstance(view, dict):
            raise invalid()
        index, offset, length = view.get("buffer"), view.get("byteOffset", 0), view.get("byteLength")
        if not all(_uint(value) for value in (index, offset, length)):
            raise invalid()
        if index >= len(buffers) or offset + length > buffers[index]["byteLength"]:
            raise invalid()
    for image in images:
        if not isinstance(image, dict) or ("uri" in image) == ("bufferView" in image):
            raise invalid()
        if "bufferView" in image:
            index = image["bufferView"]
            if not _uint(index) or index >= len(views):
                raise invalid()
    # Include extension dictionaries: checking only buffers/images misses
    # extension-owned URIs which loaders may otherwise fetch from the network.
    external = False
    stack = [document]
    while stack:
        value = stack.pop()
        if isinstance(value, dict):
            for key, child in value.items():
                if key == "uri":
                    if not isinstance(child, str) or not child:
                        raise invalid()
                    if child.startswith("data:"):
                        _data_uri_bytes(child)
                    else:
                        external = True
                stack.append(child)
        elif isinstance(value, list):
            stack.extend(value)
    reason = None
    if external:
        reason = "external_resources"
    elif (
        set(required) - set(supported_extensions)
        or (set(used) & _COMPRESSED_GLB_EXTENSIONS) - set(supported_extensions)
        or asset.get("minVersion", "2.0") != "2.0"
    ):
        reason = "unsupported_extensions"
    mesh_count, face_count = _glb_geometry_counts(document)
    return GLBValidation(reason is None, reason, tuple(required), mesh_count, face_count)


def _glb_geometry_counts(document: dict) -> tuple[int | None, int | None]:
    meshes = document.get("meshes")
    accessors = document.get("accessors")
    if not isinstance(meshes, list):
        return None, None
    count = len(meshes)
    if not isinstance(accessors, list) or "EXT_mesh_gpu_instancing" in document.get("extensionsUsed", []):
        return count, None
    faces = 0
    for mesh in meshes:
        primitives = mesh.get("primitives") if isinstance(mesh, dict) else None
        if not isinstance(primitives, list):
            return count, None
        for primitive in primitives:
            if not isinstance(primitive, dict):
                return count, None
            mode = primitive.get("mode", 4)
            if mode in (0, 1, 2, 3):
                continue
            attributes = primitive.get("attributes")
            ref = primitive.get("indices", attributes.get("POSITION") if isinstance(attributes, dict) else None)
            if mode not in (4, 5, 6) or not _uint(ref) or ref >= len(accessors):
                return count, None
            accessor = accessors[ref]
            n = accessor.get("count") if isinstance(accessor, dict) else None
            if not _uint(n) or (mode == 4 and n % 3):
                return count, None
            faces += n // 3 if mode == 4 else max(0, n - 2)
    return count, faces


def _data_uri_bytes(uri: str) -> bytes:
    header, separator, payload = uri.partition(",")
    if not separator or not header.endswith(";base64"):
        raise _error("invalid_glb", "GLB contains an invalid embedded resource")
    try:
        return base64.b64decode(payload, validate=True)
    except (ValueError, binascii.Error):
        raise _error("invalid_glb", "GLB contains an invalid embedded resource") from None


@dataclass
class _ArchiveBudget:
    entries: int = 0
    expanded: int = 0


def _preflight_zip(path: Path, limits: Model3DLimits, budget: _ArchiveBudget) -> None:
    """Count central records before ZipFile allocates a ZipInfo per entry.

    ZIP64 central directories and split archives are intentionally unsupported;
    default application limits are below their required sizes. Local ZIP64
    headers for small files remain supported.
    """
    size = path.stat().st_size
    with path.open("rb") as source:
        source.seek(max(0, size - 65557))
        tail = source.read(65557)
        offset = tail.rfind(b"PK\x05\x06")
        if offset < 0 or len(tail) - offset < 22:
            raise _error("invalid_zip", "Missing ZIP directory")
        end = struct.unpack_from("<4s4H2IH", tail, offset)
        _, disk, cd_disk, disk_count, count, cd_size, cd_offset, comment = end
        eocd_offset = max(0, size - 65557) + offset
        if (
            offset + 22 + comment != len(tail)
            or disk or cd_disk or disk_count != count
            or count == 65535 or cd_size == 0xFFFFFFFF or cd_offset == 0xFFFFFFFF
            or cd_offset + cd_size != eocd_offset
        ):
            raise _error("invalid_zip", "Unsupported or inconsistent ZIP directory")
        if count + budget.entries > limits.max_entries:
            raise _error("entry_limit", "ZIP exceeds the entry limit")
        source.seek(cd_offset)
        actual = 0
        while source.tell() < eocd_offset:
            header = source.read(46)
            if len(header) != 46 or header[:4] != b"PK\x01\x02":
                raise _error("invalid_zip", "Invalid ZIP directory entry")
            name_len, extra_len, comment_len = struct.unpack_from("<3H", header, 28)
            actual += 1
            if actual + budget.entries > limits.max_entries:
                raise _error("entry_limit", "ZIP exceeds the entry limit")
            source.seek(name_len + extra_len + comment_len, 1)
        if actual != count or source.tell() != eocd_offset:
            raise _error("invalid_zip", "Inconsistent ZIP entry count")
        budget.entries += actual


def _safe_name(info: zipfile.ZipInfo) -> str:
    name = info.orig_filename
    parts = name.rstrip("/").split("/")
    if (
        not name or "\x00" in name or "\\" in name or ":" in name
        or name.startswith("/") or any(part in {"", ".", ".."} for part in parts)
        or any(ord(char) < 32 or ord(char) == 127 for char in name)
        or any(part.endswith((" ", ".")) for part in parts)
    ):
        raise _error("unsafe_zip", "ZIP contains an unsafe entry path")
    mode = stat.S_IFMT(info.external_attr >> 16)
    if mode not in (0, stat.S_IFREG, stat.S_IFDIR):
        raise _error("unsafe_zip", "ZIP contains a link or special file")
    if (mode == stat.S_IFDIR and not info.is_dir()) or (mode == stat.S_IFREG and info.is_dir()):
        raise _error("unsafe_zip", "ZIP entry type conflicts with its path")
    if info.flag_bits & (1 | 64):
        raise _error("unsafe_zip", "ZIP contains encrypted entries")
    if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise _error("unsafe_zip", "ZIP uses an unsupported compression method")
    return "/".join(parts)


def _extract_zip(
    path: Path, destination: Path, limits: Model3DLimits, budget: _ArchiveBudget
) -> tuple[ArchiveEntry, ...]:
    _preflight_zip(path, limits, budget)
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            names: dict[str, bool] = {}
            normalized: list[tuple[zipfile.ZipInfo, str]] = []
            declared = 0
            for info in entries:
                name = _safe_name(info)
                key = unicodedata.normalize("NFC", name).casefold()
                if key in names:
                    raise _error("unsafe_zip", "ZIP contains colliding entry paths")
                names[key] = info.is_dir()
                if info.file_size > limits.max_file_bytes or info.compress_size > limits.max_file_bytes:
                    raise _error("file_limit", "ZIP entry exceeds the single-file limit")
                if info.is_dir() and info.file_size:
                    raise _error("invalid_zip", "ZIP directory contains file data")
                declared += info.file_size
                if declared + budget.expanded > limits.max_expanded_bytes:
                    raise _error("expanded_limit", "ZIP exceeds the expanded-size limit")
                normalized.append((info, name))
            for key in names:
                for parent in PurePosixPath(key).parents:
                    if str(parent) in names and not names[str(parent)]:
                        raise _error("unsafe_zip", "ZIP contains file/directory path conflicts")
            # Destination is always a fresh child of our private TemporaryDirectory.
            destination.mkdir()
            for info, name in normalized:
                target = destination.joinpath(*name.split("/"))
                if info.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    # Even directory entries must have consistent local headers/CRC.
                    with archive.open(info) as source:
                        if source.read(1):
                            raise _error("invalid_zip", "ZIP directory contains file data")
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                size = 0
                with archive.open(info) as source, target.open("xb") as output:
                    while chunk := source.read(limits.chunk_bytes):
                        size += len(chunk)
                        budget.expanded += len(chunk)
                        if size > limits.max_file_bytes:
                            raise _error("file_limit", "ZIP entry exceeds the single-file limit")
                        if budget.expanded > limits.max_expanded_bytes:
                            raise _error("expanded_limit", "ZIP exceeds the expanded-size limit")
                        output.write(chunk)
                if size != info.file_size:
                    raise _error("invalid_zip", "ZIP entry has an inconsistent size")
            return tuple(
                ArchiveEntry(name, info.file_size, info.compress_size, info.is_dir())
                for info, name in normalized
            )
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError, EOFError, zlib.error):
        raise _error("invalid_zip", "Corrupt or unsupported ZIP data") from None


def _sniff(path: Path) -> str | None:
    size = path.stat().st_size
    with path.open("rb") as source:
        prefix = source.read(min(size, 1024 * 1024))
    if prefix.startswith(b"glTF"):
        return "glb"
    if prefix.startswith((b"PK\x03\x04", b"PK\x05\x06")):
        return "zip"
    if prefix.startswith(b"Kaydara FBX Binary  \x00\x1a\x00") or (
        re.match(rb"\s*;\s*FBX \d", prefix)
        and b"FBXHeaderExtension:" in prefix
    ):
        return "fbx"
    if prefix.startswith((b"PXR-USDC", b"#usda 1.0")):
        return "usd"
    if size >= 84 and 84 + 50 * struct.unpack_from("<I", prefix, 80)[0] == size:
        return "stl"
    if (
        re.match(rb"\s*solid(?:\s|$)", prefix)
        and b"facet normal" in prefix and b"vertex " in prefix
    ):
        with path.open("rb") as source:
            source.seek(max(0, size - 4096))
            if b"endsolid" in source.read(4096):
                return "stl"
    if b"\x00" not in prefix and re.search(rb"(?m)^v[ \t]+[-+.\d]", prefix):
        if _OBJ_PRIMITIVE.search(prefix) or _has_late_obj_primitive(path, prefix):
            return "obj"
    return None


def _has_late_obj_primitive(path: Path, prefix: bytes) -> bool:
    # Large OBJ exports can list all vertices and texture coordinates first.
    # The enclosing preparation already bounds file size; cap each line read
    # and never interpret a fragment of a long line as a new OBJ statement.
    with path.open("rb") as source:
        source.seek(prefix.rfind(b"\n") + 1)
        at_line_start = True
        while chunk := source.readline(_OBJ_SNIFF_LINE_BYTES):
            if b"\x00" in chunk:
                return False
            if at_line_start and _OBJ_PRIMITIVE.match(chunk):
                return True
            at_line_start = chunk.endswith(b"\n")
    return False


def _intrinsic_format(entries: tuple[ArchiveEntry, ...], extracted: Path) -> str | None:
    files = [entry.name for entry in entries if not entry.is_directory]
    if (
        "[Content_Types].xml" in files
        and "_rels/.rels" in files
        and any(name.startswith("3D/") and name.endswith(".model") for name in files)
    ):
        return "3mf"
    # USDZ has an uncompressed root USD layer as its first file. Checking the
    # contents avoids treating an arbitrary ZIP named .usdz as an intrinsic file.
    if files and PurePosixPath(files[0]).suffix.lower() in {".usd", ".usda", ".usdc"}:
        if _sniff(extracted / files[0]) == "usd":
            return "usdz"
    return None


def _check_intrinsic(path: Path, intrinsic: str) -> None:
    if intrinsic == "usdz":
        with zipfile.ZipFile(path) as archive, path.open("rb") as source:
            for info in archive.infolist():
                if info.compress_type != zipfile.ZIP_STORED:
                    raise _error("invalid_container", "USDZ entries must be uncompressed")
                if not info.is_dir():
                    source.seek(info.header_offset)
                    header = source.read(30)
                    if len(header) != 30:
                        raise _error("invalid_container", "Invalid USDZ local header")
                    name_len, extra_len = struct.unpack_from("<HH", header, 26)
                    if (info.header_offset + 30 + name_len + extra_len) % 64:
                        raise _error("invalid_container", "USDZ entry is not 64-byte aligned")


def _prepare(
    path: Path,
    root: Path,
    model_format: str,
    limits: Model3DLimits,
    supported_extensions: Collection[str],
) -> PreparedModel3D:
    if not path.stat().st_size:
        raise _error("empty_file", "3D result is empty")
    detected = _sniff(path)
    entries: tuple[ArchiveEntry, ...] = ()
    archive_file = None
    candidates: list[Path] = []
    budget = _ArchiveBudget()
    if detected == "zip":
        extracted = root / "extracted"
        entries = _extract_zip(path, extracted, limits, budget)
        intrinsic = _intrinsic_format(entries, extracted)
        if intrinsic and model_format == intrinsic:
            _check_intrinsic(path, intrinsic)
            detected = intrinsic
        else:
            # Never silently unwrap 3MF/USDZ into a different requested format.
            if intrinsic == "3mf":
                raise _error("format_mismatch", "3D container does not match the requested format")
            for entry in entries:
                candidate = extracted / entry.name
                suffix = candidate.suffix.lower()
                matches = suffix == f".{model_format}" or (
                    model_format == "usd" and suffix in {".usda", ".usdc"}
                )
                if entry.is_directory or not matches:
                    continue
                actual = _sniff(candidate)
                if model_format in {"3mf", "usdz"} and actual == "zip":
                    nested = root / f"container-{len(candidates)}"
                    nested_entries = _extract_zip(candidate, nested, limits, budget)
                    actual = _intrinsic_format(nested_entries, nested)
                    if actual == model_format:
                        _check_intrinsic(candidate, actual)
                if actual != model_format:
                    raise _error("format_mismatch", "ZIP model content does not match its format")
                candidates.append(candidate)
            if not candidates:
                raise _error("missing_model", "ZIP contains no model in the requested format")
            target = root / "model.zip"
            path.rename(target)
            archive_file = _describe(target, "zip", limits)
            if model_format != "glb":
                return PreparedModel3D(
                    model_format, archive_file, None, None, "format_not_previewable", entries
                )
    if archive_file is None:
        if detected != model_format:
            raise _error("format_mismatch", "3D file content does not match the requested format")
        target = root / f"model.{model_format}"
        path.rename(target)
        primary = _describe(target, model_format, limits)
        candidates = [target]
    else:
        primary = archive_file
    if model_format != "glb":
        return PreparedModel3D(model_format, primary, None, None, "format_not_previewable", entries)
    validations = [
        validate_glb(candidate, limits=limits, supported_extensions=supported_extensions)
        for candidate in candidates
    ]
    if len(candidates) != 1:
        return PreparedModel3D(model_format, primary, None, None, "ambiguous_glb", entries)
    validation = validations[0]
    if archive_file and validation.preview_unavailable_reason == "external_resources":
        return PreparedModel3D(model_format, primary, None, None, "external_resources", entries)
    if archive_file:
        primary = _describe(candidates[0], "glb", limits)
    return PreparedModel3D(
        model_format,
        primary,
        archive_file,
        primary if validation.preview_available else None,
        validation.preview_unavailable_reason,
        entries,
        validation,
    )
