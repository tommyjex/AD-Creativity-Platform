import asyncio

import httpx
import pytest

from backend.app.api.dependencies import get_asset_storage_service
from backend.app.api.routes import _asset_download_filename
from backend.app.schemas import (
    AigcPipelineCreate, AigcPipelineTaskAttempt, AigcTaskStatus, AigcTaskType,
    AssetCreate, AssetRole, AssetType, Status, ToolAssetRole,
)
from backend.app.schemas.auth import UserRole
from backend.app.services.assets import AssetStorageService, MODEL3D_RENDER_VERSION, model3d_preview_item
from backend.tests.auth_helpers import authenticate_test_client
from backend.tests.test_asset_generated_model3d_storage import FileStorage, patch_download, seed, webp


def setup_assets(client, repository, monkeypatch):
    data = seed(repository)
    patch_download(monkeypatch)
    storage = FileStorage()
    service = AssetStorageService(bucket="test", client=storage)
    first = asyncio.run(service.persist_generated_model3d_asset(repository, **data))
    repository.update_aigc_task_attempt(data["task_id"], status=AigcTaskStatus.SUCCEEDED)
    repository.create_aigc_task_attempt(AigcPipelineTaskAttempt(
        task_id="model-task-2", pipeline_id=data["pipeline_id"], run_id=data["run_id"],
        node_id="model", type=AigcTaskType.MODEL3D_GENERATION, params={}, attempt=2,
    ), idempotency_key="model-task-2")
    second = asyncio.run(service.persist_generated_model3d_asset(
        repository, **{**data, "model_format": "obj", "task_id": "model-task-2"},
    ))
    client.app.dependency_overrides[get_asset_storage_service] = lambda: service
    real_client = httpx.AsyncClient
    calls = []
    def download(request):
        calls.append(request)
        key = request.url.path.lstrip("/")
        content = storage.objects.get(key)
        return httpx.Response(
            200 if content is not None else 404,
            content=content or b"",
            headers={"content-length": str(len(content or b""))},
        )
    monkeypatch.setattr(
        "backend.app.api.routes.httpx.AsyncClient",
        lambda **kwargs: real_client(**kwargs, transport=httpx.MockTransport(download)),
    )
    return data, first, second, storage, service, calls


def test_batch_order_cap_auth_scope_and_no_signed_metadata(client, repository, monkeypatch):
    data, first, second, _, _, calls = setup_assets(client, repository, monkeypatch)
    endpoint = f"/api/aigc/pipelines/{data['pipeline_id']}/model3d-previews"
    result = client.post(endpoint, json={"asset_ids": [second.id, first.id, second.id]})
    assert result.status_code == 200, result.text
    items = result.json()["items"]
    assert [item["asset_id"] for item in items] == [second.id, first.id]
    assert set(items[0]) == {
        "asset_id", "model_format", "storage_format", "mime_type", "size_bytes",
        "content_version", "texture_resolution", "preview_available", "preview_unavailable_reason",
        "cover_url", "glb_url", "download_url", "archive_url", "task_mode", "texture",
    }
    assert items[0]["task_mode"] == "image_to_textured" and items[0]["texture"] is True
    assert items[0]["storage_format"] == "zip" and not items[0]["glb_url"]
    assert items[1]["glb_url"] and items[1]["archive_url"]
    assert not calls
    assert "object_key" not in result.text and "X-Tos-" not in result.text
    assert client.post(endpoint, json={"asset_ids": [first.id] * 201}).status_code == 422
    assert client.post(endpoint, json={"asset_ids": []}).json() == {"items": []}
    assert client.post(endpoint, json={"asset_ids": [first.id, "missing"]}).status_code == 404
    other = repository.create_aigc_pipeline(AigcPipelineCreate(name="Other"))
    assert client.post(
        f"/api/aigc/pipelines/{other.id}/model3d-previews", json={"asset_ids": [first.id]},
    ).status_code == 404
    hidden = repository.update_asset(first.id, asset_role=AssetRole.INTERNAL_BASE)
    assert client.post(endpoint, json={"asset_ids": [hidden.id]}).status_code == 404


def test_downloads_and_cover_versioned_idempotent_upload(client, repository, monkeypatch):
    data, asset, obj, storage, service, _ = setup_assets(client, repository, monkeypatch)
    item = model3d_preview_item(asset)
    for url, expected, extension in [
        (item.download_url, storage.objects[asset.object_key], ".glb"),
        (item.archive_url, storage.objects[asset.metadata["model3d_archive_object_key"]], ".zip"),
        (model3d_preview_item(obj).download_url, storage.objects[obj.object_key], ".zip"),
    ]:
        response = client.get(url)
        assert response.status_code == 200, response.text
        assert response.content == expected
        assert extension in response.headers["content-disposition"]
        assert response.headers["cache-control"] == "private, no-store"
        assert "X-Tos-" not in str(response.headers)
    cover_path = f"/api/aigc/pipelines/{data['pipeline_id']}/assets/{asset.id}/model3d-cover"
    params = {"content_version": item.content_version, "render_version": MODEL3D_RENDER_VERSION}
    put = lambda content, **kw: client.put(cover_path, content=content, params=params, **kw)
    assert put(webp(), headers={"content-type": "image/png"}).status_code == 415
    assert put(b"invalid", headers={"content-type": "image/webp"}).status_code == 422
    assert put(webp((20, 20)), headers={"content-type": "image/webp"}).status_code == 422
    assert put(b"x" * (1024 * 1024 + 1), headers={"content-type": "image/webp"}).status_code == 413
    params["content_version"] = "stale"
    assert put(webp(), headers={"content-type": "image/webp"}).status_code == 409
    params["content_version"] = item.content_version
    params["render_version"] = "old-render"
    assert put(webp(), headers={"content-type": "image/webp"}).status_code == 409
    params["render_version"] = MODEL3D_RENDER_VERSION
    result = put(webp(), headers={"content-type": "image/webp"})
    assert result.status_code == 200, result.text
    assert MODEL3D_RENDER_VERSION in result.json()["cover_url"]
    count = len(storage.puts)
    assert put(webp(), headers={"content-type": "image/webp"}).json() == result.json()
    assert len(storage.puts) == count
    public_asset = client.get(f"/api/assets/{asset.id}")
    assert public_asset.status_code == 200
    public_metadata = public_asset.json()["metadata"]
    assert public_metadata["cover_url"] == result.json()["cover_url"]
    assert not any(key.endswith("_object_key") for key in public_metadata)
    cover = client.get(result.json()["cover_url"])
    assert cover.status_code == 200 and cover.content == webp()
    assert cover.headers["cache-control"] == "private, max-age=300, must-revalidate"
    assert cover.headers["content-type"] == "image/webp"
    assert client.get(f"/api/assets/{asset.id}/content?content_version=old").status_code == 409
    assert client.get(result.json()["cover_url"].replace(MODEL3D_RENDER_VERSION, "old")).status_code == 404
    current = repository.get_asset(asset.id)
    repository.update_asset(asset.id, metadata={**current.metadata, "model3d_cover_render_version": "old"})
    assert model3d_preview_item(repository.get_asset(asset.id)).cover_url is None
    assert client.get(f"/api/assets/{asset.id}").json()["metadata"]["cover_url"] is None
    assert client.get(result.json()["cover_url"]).status_code == 404
    repository.update_asset(asset.id, metadata={**current.metadata, "model3d_cover_content_version": "old"})
    assert client.get(f"/api/assets/{asset.id}").json()["metadata"]["cover_url"] is None
    repository.update_asset(asset.id, asset_role=AssetRole.INTERNAL_BASE)
    for suffix in ["content", "model3d-cover", "model3d-archive", "model3d-preview"]:
        assert client.get(f"/api/assets/{asset.id}/{suffix}").status_code == 404


@pytest.mark.parametrize("role", [None, UserRole.VIEWER, UserRole.CREATOR])
def test_global_auth_viewer_reads_creator_writes(anonymous_client, repository, monkeypatch, role):
    client = anonymous_client
    if role is not None:
        authenticate_test_client(client, repository, role=role)
    data, asset, _, _, _, _ = setup_assets(client, repository, monkeypatch)
    base = f"/api/aigc/pipelines/{data['pipeline_id']}"
    response = client.post(f"{base}/model3d-previews", json={"asset_ids": [asset.id]})
    assert response.status_code == (401 if role is None else 200), response.text
    for url in [model3d_preview_item(asset).download_url, model3d_preview_item(asset).archive_url]:
        assert client.get(url).status_code == (401 if role is None else 200)
    write = client.put(
        f"{base}/assets/{asset.id}/model3d-cover",
        params={"content_version": asset.metadata["content_version"]},
        content=webp(), headers={"content-type": "image/webp"},
    )
    assert write.status_code == (401 if role is None else 403 if role == UserRole.VIEWER else 200), write.text
    if role == UserRole.VIEWER:
        assert client.post(f"{base}/runs", json={"mode": "full"}).status_code == 403


@pytest.mark.parametrize("model_format", ["glb", "fbx", "obj", "3mf", "usd", "usdz", "stl", "zip"])
def test_download_filename_uses_storage_format_and_ignores_nonstring_name(model_format):
    from backend.app.services.model3d_assets import MIME_TYPES
    from backend.app.schemas import Asset
    asset = Asset(**AssetCreate(
        type=AssetType.GENERATED_MODEL3D, status=Status.SUCCEEDED, tool_asset_role=ToolAssetRole.OUTPUT,
        mime_type=MIME_TYPES[model_format], metadata={"name": {"bad": "metadata"}, "storage_format": model_format},
    ).model_dump())
    assert _asset_download_filename(asset).endswith(f".{model_format}")
    assert _asset_download_filename(asset, preferred="fake.glb").endswith(f".{model_format}")
