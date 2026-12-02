"""Deterministic file fixtures only; no provider generation or remote storage."""

import asyncio
import io
import json
import stat
import struct
import zipfile

import httpx
import pytest

from backend.app.services import model3d_assets as files
from backend.app.services.model3d_assets import Model3DAssetError, Model3DLimits, prepare_model3d


def glb(document=None, binary=None):
    document = document if document is not None else {"asset": {"version": "2.0"}}
    payload = json.dumps(document, separators=(",", ":")).encode()
    payload += b" " * (-len(payload) % 4)
    chunks = struct.pack("<II", len(payload), 0x4E4F534A) + payload
    if binary is not None:
        binary += b"\0" * (-len(binary) % 4)
        chunks += struct.pack("<II", len(binary), 0x004E4942) + binary
    return struct.pack("<4sII", b"glTF", 2, len(chunks) + 12) + chunks


def archive(entries, compression=zipfile.ZIP_DEFLATED):
    result = io.BytesIO()
    with zipfile.ZipFile(result, "w", compression=compression) as output:
        for name, content in entries:
            output.writestr(name, content)
    return result.getvalue()


def usdz():
    result = io.BytesIO()
    name = "scene.usda"
    info = zipfile.ZipInfo(name)
    padding = (-(30 + len(name) + 4)) % 64
    info.extra = struct.pack("<HH", 0xFFFF, padding) + b"\0" * padding
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_STORED) as output:
        output.writestr(info, b"#usda 1.0\n")
    return result.getvalue()


def fixture_bytes(model_format):
    return {
        "glb": glb(),
        "fbx": b"Kaydara FBX Binary  \x00\x1a\x00" + struct.pack("<I", 7400),
        "obj": b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf -3 -2 -1\n",
        "3mf": archive([
            ("[Content_Types].xml", b"<Types/>"),
            ("_rels/.rels", b"<Relationships/>"),
            ("3D/3dmodel.model", b"<model/>"),
        ]),
        "usd": b"#usda 1.0\n",
        "usdz": usdz(),
        "stl": b"\0" * 80 + struct.pack("<I", 1) + b"\0" * 50,
    }[model_format]


@pytest.mark.parametrize("model_format", sorted(files.MODEL_FORMATS))
@pytest.mark.parametrize("wrapped", [False, True])
def test_all_formats_preserve_real_bytes_and_container_identity(model_format, wrapped, tmp_path):
    content = fixture_bytes(model_format)
    source = archive([(f"models/main.{model_format}", content), ("textures/albedo.png", b"texture")]) if wrapped else content
    with prepare_model3d(io.BytesIO(source), model_format=model_format, temp_dir=tmp_path) as result:
        expected = "zip" if wrapped and model_format != "glb" else model_format
        assert result.model_format == model_format
        assert result.primary.storage_format == expected
        assert result.primary.mime_type == files.MIME_TYPES[expected]
        assert result.primary.path.read_bytes() == (source if expected == "zip" else content)
        assert result.primary.size_bytes == len(result.primary.path.read_bytes())
        assert len(result.primary.sha256) == 64
        assert bool(result.preview) == (model_format == "glb")
        if wrapped and model_format == "glb":
            assert result.archive.path.read_bytes() == source
    assert not list(tmp_path.iterdir())


def test_obj_archive_accepts_faces_after_the_initial_megabyte():
    vertices = b"v 0 0 0\n" * 140_000
    source = archive([
        ("model.obj", vertices + b"f 1 2 3\n"),
        ("model.mtl", b"map_Kd textures/albedo.png\n"),
        ("textures/albedo.png", b"texture"),
    ])
    with prepare_model3d(io.BytesIO(source), model_format="obj") as result:
        assert result.primary.storage_format == "zip"
        assert result.primary.path.read_bytes() == source
        assert result.preview is None


def test_obj_sniff_does_not_count_a_partial_comment_line_as_a_face():
    vertices = b"v 0 0 0\n" * 140_000
    comment = b"#" * files._OBJ_SNIFF_LINE_BYTES + b"f 1 2 3\n"
    with pytest.raises(Model3DAssetError) as rejected:
        with prepare_model3d(io.BytesIO(archive([("model.obj", vertices + comment)])), model_format="obj"):
            pytest.fail("A fragment of an OBJ comment must not be treated as a face")
    assert rejected.value.code == "format_mismatch"


@pytest.mark.parametrize("reason", ["ambiguous_glb", "external_resources", "unsupported_extensions"])
def test_glb_preview_fallback_preserves_download(reason):
    document = {"asset": {"version": "2.0"}}
    if reason == "external_resources":
        document["buffers"] = [{"uri": "texture.bin", "byteLength": 1}]
    if reason == "unsupported_extensions":
        document["extensionsRequired"] = ["VENDOR_unknown"]
    entries = [("unknown/path.glb", glb(document)), ("texture.bin", b"x")]
    if reason == "ambiguous_glb":
        entries.append(("second.glb", glb()))
    content = archive(entries)
    with prepare_model3d(io.BytesIO(content), model_format="glb") as result:
        assert result.preview is None
        assert result.preview_unavailable_reason == reason
        assert result.primary.storage_format == ("glb" if reason == "unsupported_extensions" else "zip")
        assert (result.archive or result.primary).path.read_bytes() == content


@pytest.mark.parametrize("document,binary", [
    ({}, None),
    ({"asset": {"version": "1.0"}}, None),
    ({"asset": {"version": "2.0"}, "buffers": [{"byteLength": 5}]}, b"1234"),
    ({"asset": {"version": "2.0"}, "bufferViews": [{"buffer": 0, "byteLength": 4}]}, None),
    ({"asset": {"version": "2.0"}, "images": [{"bufferView": 0}]}, None),
    ({"asset": {"version": "2.0"}, "buffers": [{"uri": "data:;base64,!", "byteLength": 1}]}, None),
    ({"asset": {"version": "2.0"}, "buffers": [{"uri": "data:;base64,eA==", "byteLength": 2}]}, None),
    ({"asset": {"version": "2.0"}}, b"orphan"),
    ({"asset": {"version": "2.0"}, "extensionsRequired": [False]}, None),
])
def test_invalid_glb_json_resources_fail_persistence(document, binary):
    with pytest.raises(Model3DAssetError, match="GLB"):
        with prepare_model3d(io.BytesIO(glb(document, binary)), model_format="glb"):
            pass


@pytest.mark.parametrize("offset,value", [(4, 1), (8, 99999), (12, 99999), (16, 0)])
def test_invalid_glb_headers_and_chunks(offset, value):
    content = bytearray(glb())
    struct.pack_into("<I", content, offset, value)
    with pytest.raises(Model3DAssetError):
        with prepare_model3d(io.BytesIO(content), model_format="glb"):
            pass


def test_embedded_glb_and_extension_uri_detection():
    document = {
        "asset": {"version": "2.0"}, "buffers": [{"byteLength": 3}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 3}],
        "images": [{"bufferView": 0, "mimeType": "image/png"}],
    }
    with prepare_model3d(io.BytesIO(glb(document, b"123")), model_format="glb") as result:
        assert result.preview
    document["extensions"] = {"test": {"uri": "https://external.example/private"}}
    with prepare_model3d(io.BytesIO(glb(document, b"123")), model_format="glb") as result:
        assert result.preview_unavailable_reason == "external_resources"


def test_frontend_supported_extensions_and_missing_local_decoders():
    for extensions, preview in [
        ({"extensionsRequired": ["KHR_materials_unlit"]}, True),
        ({"extensionsUsed": ["KHR_draco_mesh_compression"]}, False),
        ({"extensionsRequired": ["KHR_texture_basisu"]}, False),
    ]:
        content = glb({"asset": {"version": "2.0"}, **extensions})
        with prepare_model3d(io.BytesIO(content), model_format="glb") as result:
            assert bool(result.preview) == preview
            if not preview:
                assert result.preview_unavailable_reason == "unsupported_extensions"


@pytest.mark.parametrize("name", [
    "../escape.glb", "/absolute.glb", "C:/model.glb", "a\\model.glb", "a/./model.glb",
    "a//model.glb", "a/../model.glb", "a /model.glb", "a./model.glb", "a\n/model.glb",
])
def test_zip_rejects_unsafe_paths_and_cleans(name, tmp_path):
    with pytest.raises(Model3DAssetError) as error:
        with prepare_model3d(io.BytesIO(archive([(name, glb())])), model_format="glb", temp_dir=tmp_path):
            pass
    assert error.value.code == "unsafe_zip"
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("entries", [
    [("a.glb", glb()), ("A.glb", glb())],
    [("a", b"file"), ("a/model.glb", glb())],
])
def test_zip_rejects_collisions(entries):
    with pytest.raises(Model3DAssetError, match="ZIP"):
        with prepare_model3d(io.BytesIO(archive(entries)), model_format="glb"):
            pass


def test_zip_rejects_symlink_and_encrypted_entries():
    info = zipfile.ZipInfo("model.glb")
    info.create_system = 3
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    malicious = [archive([(info, b"/etc/passwd")])]
    content = bytearray(archive([("model.glb", glb())]))
    struct.pack_into("<H", content, 6, 1)
    central = content.index(b"PK\x01\x02")
    struct.pack_into("<H", content, central + 8, 1)
    malicious.append(content)
    for content in malicious:
        with pytest.raises(Model3DAssetError) as error:
            with prepare_model3d(io.BytesIO(content), model_format="glb"):
                pass
        assert error.value.code == "unsafe_zip"


def test_zip_crc_corruption_and_nested_container_budget():
    content = bytearray(archive([("main.glb", glb())], compression=zipfile.ZIP_STORED))
    index = content.index(b"glTF")
    content[index + 4] ^= 1
    with pytest.raises(Model3DAssetError) as error:
        with prepare_model3d(io.BytesIO(content), model_format="glb"):
            pass
    assert error.value.code == "invalid_zip"
    content = archive([("model.3mf", fixture_bytes("3mf"))])
    with pytest.raises(Model3DAssetError) as error:
        with prepare_model3d(io.BytesIO(content), model_format="3mf", limits=Model3DLimits(max_entries=3)):
            pass
    assert error.value.code == "entry_limit"


@pytest.mark.parametrize("limits,content,code", [
    (Model3DLimits(max_file_bytes=2), glb(), "file_limit"),
    (Model3DLimits(max_entries=1), archive([("a.glb", glb()), ("b", b"x")]), "entry_limit"),
    (Model3DLimits(max_expanded_bytes=10), archive([("a.glb", glb())]), "expanded_limit"),
    (Model3DLimits(max_glb_json_bytes=2), glb(), "json_limit"),
])
def test_configurable_limits(limits, content, code, tmp_path):
    with pytest.raises(Model3DAssetError) as error:
        with prepare_model3d(io.BytesIO(content), model_format="glb", limits=limits, temp_dir=tmp_path):
            pass
    assert error.value.code == code
    assert not list(tmp_path.iterdir())


def test_container_alignment_mismatch_missing_model_and_corruption():
    samples = [
        ("usdz", archive([("scene.usda", fixture_bytes("usd"))])),
        ("glb", fixture_bytes("3mf")),
        ("glb", archive([("model.obj", fixture_bytes("obj"))])),
        ("glb", archive([("model.glb", b"glTFinvalid")])),
        ("glb", archive([("model.glb", glb())])[:-3]),
        ("glb", b""),
    ]
    for model_format, content in samples:
        with pytest.raises(Model3DAssetError):
            with prepare_model3d(io.BytesIO(content), model_format=model_format):
                pass


class Chunks(httpx.AsyncByteStream):
    def __init__(self, content):
        self.content = content

    async def __aiter__(self):
        for offset in range(0, len(self.content), 7):
            yield self.content[offset:offset + 7]


def test_stream_download_redirect_validation_limits_and_cleanup(monkeypatch, tmp_path):
    validated, requests = [], []

    async def validate(url):
        validated.append(url)
        if "private" in url:
            raise ValueError("private")

    monkeypatch.setattr(files, "validate_public_https_url", validate)

    def handler(request):
        requests.append(request)
        if request.url.path == "/redirect":
            return httpx.Response(302, headers={"location": "https://private.example/file"})
        return httpx.Response(200, stream=Chunks(archive([("model.glb", glb())])))

    async def exercise():
        kwargs = dict(model_format="glb", transport=httpx.MockTransport(handler), temp_dir=tmp_path)
        async with files.download_model3d("https://public.example/file", **kwargs) as result:
            assert result.preview and result.archive
        with pytest.raises(Model3DAssetError) as error:
            async with files.download_model3d("https://public.example/redirect", **kwargs):
                pass
        assert error.value.code == "unsafe_url"
        with pytest.raises(Model3DAssetError) as error:
            async with files.download_model3d(
                "https://public.example/file", limits=Model3DLimits(max_file_bytes=10), **kwargs,
            ):
                pass
        assert error.value.code == "file_limit"

    asyncio.run(exercise())
    assert any("private" in url for url in validated)
    assert all("private" not in str(request.url) for request in requests)
    assert all("authorization" not in request.headers for request in requests)
    assert not list(tmp_path.iterdir())
