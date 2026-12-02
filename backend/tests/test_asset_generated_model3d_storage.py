import asyncio
import io
import threading
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from PIL import Image

from backend.app.repositories import InMemoryRepository
from backend.app.schemas import (
    AigcPipelineCreate, AigcPipelineDefinitionV2, AigcPipelineRun, AigcPipelineRunNode,
    AigcPipelineTaskAttempt, AigcTaskType, AssetCreate, AssetType, Status, ToolAssetRole,
)
from backend.app.services import assets
from backend.app.services.assets import AssetStorageService, model3d_preview_item
from backend.app.services.model3d_assets import Model3DAssetError, prepare_model3d
from backend.app.services.seed3d import Seed3DError, Seed3DResult
from backend.app.services.aigc_gateway import AigcModelGateway
from backend.tests.conftest import FakeObjectStorageClient
from backend.tests.test_model3d_assets import archive, fixture_bytes, glb


class FileStorage(FakeObjectStorageClient):
    def put_object_from_file(self, *, key, file_path, content_type, size_bytes):
        with open(file_path, "rb") as source:
            content = source.read()
        assert size_bytes == len(content)
        self.put_object(key=key, content=content, content_type=content_type)


@pytest.mark.parametrize(("form", "error"), [
    ("legacy-glb", None), ("derived-glb", None), ("archive", "invalid_mesh_format"),
    ("external", "mesh_external_resources"), ("too-many-meshes", "mesh_geometry_limit"),
    ("too-many-faces", "mesh_geometry_limit"), ("too-large", "mesh_size_limit"),
    ("unknown-topology", None),
])
def test_mesh_input_uses_raw_glb_and_checks_known_limits(form, error):
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    document = {"asset": {"version": "2.0"}}
    if form == "external":
        document["images"] = [{"uri": "texture.png"}]
    elif form == "too-many-meshes":
        document["meshes"] = [{"primitives": []}] * 31
    elif form == "too-many-faces":
        document["meshes"] = [{"primitives": [{"indices": 0}]}]
        document["accessors"] = [{"count": 10500003}]
    elif form == "unknown-topology":
        document["meshes"] = [{"primitives": [{"mode": 8}]}]
        document["accessors"] = []
    content = glb(document)
    storage.put_object(key="raw.glb", content=content, content_type="model/gltf-binary")
    variant = form in {"derived-glb", "archive"}
    asset = InMemoryRepository().create_asset(AssetCreate(
        type=AssetType.GENERATED_MODEL3D, status=Status.SUCCEEDED, tool_asset_role=ToolAssetRole.OUTPUT,
        object_key="outer.zip" if variant else "raw.glb",
        mime_type="application/zip" if variant else "model/gltf-binary",
        size_bytes=200 * 1024 * 1024 if form == "too-large" else len(content),
        metadata={
            "model_format": "glb", "storage_format": "zip" if variant else "glb",
            **({"model3d_preview_object_key": "raw.glb"} if form == "derived-glb" else {}),
        },
    ))
    if error:
        with pytest.raises(Model3DAssetError) as caught:
            asyncio.run(service.signed_seed3d_mesh_url(asset, expires=7200))
        assert caught.value.code == error
    else:
        url = asyncio.run(service.signed_seed3d_mesh_url(asset, expires=7200))
        assert "raw.glb" in url and "outer.zip" not in url


def seed(repository):
    definition = AigcPipelineDefinitionV2.model_validate({
        "schemaVersion": 2,
        "nodes": [{
            "id": "model", "type": "model3d_generation", "position": {"x": 0, "y": 0},
            "size": {"width": 280, "height": 200}, "config": {},
        }], "edges": [],
    })
    pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(name="3D", definition=definition))
    run = repository.create_aigc_run(
        AigcPipelineRun(
            id="model-run", pipeline_id=pipeline.id, run_number=1,
            pipeline_revision=pipeline.revision, mode="full", definition_snapshot=definition,
        ), idempotency_key="model-run", nodes=[AigcPipelineRunNode(node_id="model", included_in_plan=True)],
    )
    repository.create_aigc_task_attempt(AigcPipelineTaskAttempt(
        task_id="model-task", pipeline_id=pipeline.id, run_id=run.run.id, node_id="model",
        type=AigcTaskType.MODEL3D_GENERATION, params={},
    ), idempotency_key="model-task")
    repository.create_asset(AssetCreate(
        id="reference", type=AssetType.UPLOADED_IMAGE, tool_asset_role=ToolAssetRole.INPUT,
        mime_type="image/png", status=Status.SUCCEEDED,
    ))
    return dict(
        source_url="https://provider.example/model.zip?secret=never-store",
        model_format="glb", pipeline_id=pipeline.id, run_id=run.run.id,
        node_id="model", task_id="model-task", provider_task_id="provider-task",
        model="doubao-seed3d-3-0-261128", geometry_quality="medium", texture_resolution="4k",
        input_asset_ids={"reference_images": ["reference"]}, input_roles=["front_view"],
        usage={"completion_tokens": 10, "completion_tokens_details": {"geometry_tokens": 7}},
    )


def patch_download(monkeypatch, content=None):
    @asynccontextmanager
    async def download(url, *, model_format, **kwargs):
        source = content or archive([(f"arbitrary/main.{model_format}", fixture_bytes(model_format))])
        with prepare_model3d(io.BytesIO(source), model_format=model_format) as prepared:
            yield prepared
    monkeypatch.setattr(assets, "download_model3d", download)


@pytest.mark.parametrize("authorized", [True, False])
def test_transfer_gateway_signs_mesh_and_persists_both_input_slots(monkeypatch, authorized):
    repo = InMemoryRepository()
    data = seed(repo)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    patch_download(monkeypatch, glb())
    repo.update_asset("reference", object_key="image.png", size_bytes=100, metadata={"width": 512, "height": 512})
    content = glb()
    storage.put_object(key="mesh.glb", content=content, content_type="model/gltf-binary")
    repo.create_asset(AssetCreate(
        id="mesh", type="generated_model3d", status="succeeded", tool_asset_role="output",
        asset_role="public" if authorized else "internal_base",
        object_key="mesh.glb", size_bytes=len(content), mime_type="model/gltf-binary",
        metadata={"model_format": "glb", "storage_format": "glb"},
    ))
    calls = []

    async def generate(params, urls, *, mesh_url, save_state, **kwargs):
        calls.append(mesh_url)
        save_state({"submission_status": "submitted", "provider_task_id": "mock-task"})
        return Seed3DResult("mock-task", data["source_url"], {})

    client = SimpleNamespace(generate=generate, settings=SimpleNamespace(ark_seed3d_timeout_seconds=720))
    gateway = AigcModelGateway(repo, SimpleNamespace(), service, seed3d_client_factory=lambda: client)
    task = repo.get_aigc_task_attempt("model-task").model_copy(update={"params": {
        "task_mode": "mesh_to_texture", "model": data["model"], "file_format": "glb",
        "mesh_asset_id": "mesh", "reference_image_asset_ids": ["reference"],
        "reference_image_roles": ["front_view"], "texture_resolution": "4K", "preserve_uv": True,
    }})
    if not authorized:
        with pytest.raises(Seed3DError) as caught:
            asyncio.run(gateway._execute_seed3d(task))
        assert caught.value.code == "mesh_unavailable" and not calls
        return
    result = asyncio.run(gateway._execute_seed3d(task))
    assert len(calls) == 1 and "/mesh.glb?" in calls[0]
    assert "X-Tos-Signature" not in result.model_dump_json()
    assert result.assets[0].metadata["task_mode"] == "mesh_to_texture"
    refs = repo.list_aigc_task_assets("model-task")
    assert {(ref.direction.value, ref.slot, ref.asset_id) for ref in refs} == {
        ("input", "reference_images", "reference"), ("input", "mesh_to_texture", "mesh"),
        ("output", "model3d", result.assets[0].asset_id),
    }


@pytest.fixture(params=["memory", "sql"])
def model_repository(request):
    return InMemoryRepository() if request.param == "memory" else request.getfixturevalue("mysql_repository")


@pytest.mark.parametrize("model_format", ["glb", "fbx", "obj", "3mf", "usd", "usdz", "stl"])
def test_persist_seven_formats_atomic_trace_and_no_media_probe(model_repository, monkeypatch, model_format):
    repository = model_repository
    data = seed(repository)
    data["model_format"] = model_format
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    def no_media(*args, **kwargs):
        raise AssertionError("3D files must not use image or media inspection")
    monkeypatch.setattr(assets.Image, "open", no_media)
    monkeypatch.setattr(assets, "probe_audio", no_media)
    asset = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    assert asset.type == AssetType.GENERATED_MODEL3D
    assert asset.size_bytes == len(storage.objects[asset.object_key])
    assert asset.metadata["storage_format"] == ("glb" if model_format == "glb" else "zip")
    assert asset.metadata["input_roles"] == ["front_view"]
    assert asset.metadata["usage"] == data["usage"]
    assert "total_tokens" not in asset.metadata["usage"]
    assert "never-store" not in asset.model_dump_json()
    refs = repository.list_aigc_task_assets("model-task")
    assert [(ref.slot, ref.asset_id) for ref in refs] == [
        ("reference_images", "reference"), ("model3d", asset.id),
    ]
    dto = model3d_preview_item(asset)
    assert dto.download_url.startswith(f"/api/assets/{asset.id}/content?")
    assert dto.preview_available == (model_format == "glb")
    assert "object_key" not in dto.model_dump_json() and "provider.example" not in dto.model_dump_json()
    service.delete_asset_objects(asset)
    assert not storage.objects


@pytest.mark.parametrize("failure", ["first_upload", "archive_upload", "database", "references"])
def test_rollback_includes_partial_writes(model_repository, monkeypatch, failure):
    repository = model_repository
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    original = storage.put_object
    def fail_upload(**kwargs):
        original(**kwargs)
        if failure == "first_upload" or len(storage.puts) == 2:
            raise RuntimeError("secret provider URL")
    if "upload" in failure:
        monkeypatch.setattr(storage, "put_object", fail_upload)
    elif failure == "database":
        def fail_create(*args, **kwargs):
            raise RuntimeError("secret database")
        monkeypatch.setattr(repository, "create_aigc_output_asset", fail_create)
    else:
        data["input_asset_ids"] = {"reference_images": ["missing"]}
    with pytest.raises(Model3DAssetError) as error:
        asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    assert "secret" not in str(error.value)
    assert not storage.objects
    assert not repository.list_aigc_task_assets("model-task")
    assert all(asset.type != AssetType.GENERATED_MODEL3D for asset in repository.list_assets())


def test_cancellation_waits_for_late_upload_before_rollback(monkeypatch):
    repository = InMemoryRepository()
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    entered, release = threading.Event(), threading.Event()
    original = storage.put_object_from_file
    def blocked(**kwargs):
        entered.set()
        assert release.wait(5)
        original(**kwargs)
    monkeypatch.setattr(storage, "put_object_from_file", blocked)
    service = AssetStorageService(bucket="test", client=storage)
    async def exercise():
        task = asyncio.create_task(service.persist_generated_model3d_asset(repository, **data))
        assert await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(exercise())
    assert not storage.objects and storage.deletes
    assert not repository.list_aigc_task_assets("model-task")


def webp(size=(640, 480), color="red", format="WEBP"):
    content = io.BytesIO()
    Image.new("RGB", size, color=color).save(content, format=format)
    return content.getvalue()


def test_cover_version_validation_idempotency_cleanup_and_rollback(monkeypatch):
    repository = InMemoryRepository()
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    asset = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    version = asset.metadata["content_version"]
    for content in [b"fake", webp((20, 20)), webp(format="PNG"), b"x" * (1024 * 1024 + 1)]:
        with pytest.raises(Model3DAssetError):
            service.store_model3d_cover(repository, asset.id, content_version=version, content=content)
    with pytest.raises(Model3DAssetError) as error:
        service.store_model3d_cover(repository, asset.id, content_version="old", content=webp())
    assert error.value.code == "content_version_mismatch"
    asset = service.store_model3d_cover(repository, asset.id, content_version=version, content=webp())
    puts = len(storage.puts)
    repeated = service.store_model3d_cover(repository, asset.id, content_version=version, content=webp(color="blue"))
    assert repeated.metadata == asset.metadata and len(storage.puts) == puts
    assert model3d_preview_item(asset).cover_url
    assert storage.objects[asset.metadata["model3d_cover_object_key"]] == webp()
    service.delete_asset_objects(asset)
    assert not storage.objects


def test_cover_database_failure_cleans_only_derivative(monkeypatch):
    repository = InMemoryRepository()
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    asset = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    before = dict(storage.objects)
    def fail_update(*args, **kwargs):
        raise RuntimeError("private data")
    monkeypatch.setattr(repository, "commit_model3d_cover", fail_update)
    with pytest.raises(Model3DAssetError):
        service.store_model3d_cover(repository, asset.id, content_version=asset.metadata["content_version"], content=webp())
    assert storage.objects == before


def test_deletion_cleans_distinct_preview_cover_archive_once(monkeypatch):
    repository = InMemoryRepository()
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    asset = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    asset = service.store_model3d_cover(
        repository, asset.id, content_version=asset.metadata["content_version"], content=webp(),
    )
    storage.objects["distinct-preview.glb"] = fixture_bytes("glb")
    asset = repository.update_asset(
        asset.id, metadata={**asset.metadata, "model3d_preview_object_key": "distinct-preview.glb"},
    )
    service.delete_asset_objects(asset)
    assert not storage.objects and len(storage.deletes) == len(set(storage.deletes)) == 4


@pytest.mark.parametrize("race", ["deleted", "version_changed"])
def test_cover_post_upload_race_rolls_back_without_overwriting(monkeypatch, race):
    from backend.app.repositories import NotFoundError
    repository = InMemoryRepository()
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    asset = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    before = dict(storage.objects)
    original_put, original_get = storage.put_object, repository.get_asset
    def put(**kwargs):
        original_put(**kwargs)
        if race == "deleted":
            def gone(asset_id):
                raise NotFoundError("deleted")
            monkeypatch.setattr(repository, "get_asset", gone)
        else:
            repository.update_asset(asset.id, metadata={**asset.metadata, "content_version": "new"})
    monkeypatch.setattr(storage, "put_object", put)
    with pytest.raises((NotFoundError, Model3DAssetError)):
        service.store_model3d_cover(repository, asset.id, content_version=asset.metadata["content_version"], content=webp())
    assert storage.objects == before
    if race == "version_changed":
        assert original_get(asset.id).metadata["content_version"] == "new"
        assert "model3d_cover_object_key" not in original_get(asset.id).metadata


def test_competing_cover_uploads_keep_only_first_committed_object(model_repository, monkeypatch):
    data = seed(model_repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    first = AssetStorageService(bucket="test", client=storage)
    second = AssetStorageService(bucket="test", client=storage)
    asset = asyncio.run(first.persist_generated_model3d_asset(model_repository, **data))
    original_put = storage.put_object
    version = asset.metadata["content_version"]
    winning_cover = webp(color="blue")
    existing_objects = set(storage.objects)

    def overlapping_upload(**kwargs):
        original_put(**kwargs)
        monkeypatch.setattr(storage, "put_object", original_put)
        second.store_model3d_cover(model_repository, asset.id, content_version=version, content=winning_cover)

    monkeypatch.setattr(storage, "put_object", overlapping_upload)
    result = first.store_model3d_cover(model_repository, asset.id, content_version=version, content=webp())
    key = result.metadata["model3d_cover_object_key"]
    assert set(storage.objects) - existing_objects == {key}
    assert storage.objects[key] == winning_cover
    assert result.metadata == model_repository.get_asset(asset.id).metadata


def test_model3d_tls_events_are_sanitized_and_logging_failure_is_nonfatal(monkeypatch, capsys):
    from backend.tests.test_asset_generated_audio_storage import _install_capturing_tls
    import json
    sink = _install_capturing_tls(monkeypatch)
    repository = InMemoryRepository()
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    asset = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    with pytest.raises(Model3DAssetError):
        service.store_model3d_cover(repository, asset.id, content_version="old", content=webp())
    events = [event for event in sink.events if event["event"].startswith("model3d.")]
    assert any(event["outcome"] == "succeeded" for event in events)
    failed = [event for event in events if event["outcome"] == "failed"][0]
    assert failed["error_type"] == "Model3DAssetError" and failed["phase"] == "cover"
    assert failed["pipeline_id"] == data["pipeline_id"]
    serialized = json.dumps(events)
    assert "never-store" not in serialized and "object_key" not in serialized and "https:" not in serialized
    assert not capsys.readouterr().out
    def broken(*args, **kwargs):
        raise RuntimeError("logging unavailable")
    monkeypatch.setattr("backend.app.services.model3d_assets.emit_tls_only_event", broken)
    assert service.store_model3d_cover(
        repository, asset.id, content_version=asset.metadata["content_version"], content=webp(),
    ).id == asset.id
