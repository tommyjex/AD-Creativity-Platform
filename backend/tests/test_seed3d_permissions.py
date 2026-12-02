from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from backend.app.api.dependencies import require_business_access
from backend.app.schemas import AigcPipelineCreate
from backend.tests.test_aigc_seed3d_execution import definition
from backend.tests.test_auth_api import _setup


@pytest.mark.parametrize("path,method,allowed", [
    ("/api/aigc/pipelines/{pipeline_id}/model3d-previews", "POST", True),
    ("/api/aigc/pipelines/{pipeline_id}/model3d-previews", "PUT", False),
    ("/api/other/model3d-previews", "POST", False),
    ("/api/aigc/pipelines/{pipeline_id}/assets/{asset_id}/model3d-cover", "PUT", False),
    ("/api/aigc/pipelines/{pipeline_id}/runs", "POST", False),
])
def test_only_exact_resolved_manifest_route_is_read_only(path, method, allowed):
    request = Request({"type": "http", "method": method, "path": path, "route": SimpleNamespace(path=path)})
    principal = SimpleNamespace(user=SimpleNamespace(role="viewer", must_change_password=False))
    if allowed:
        assert require_business_access(request, principal) is principal
    else:
        with pytest.raises(HTTPException) as caught:
            require_business_access(request, principal)
        assert caught.value.status_code == 403
    principal.user.must_change_password = True
    with pytest.raises(HTTPException) as caught:
        require_business_access(request, principal)
    assert caught.value.detail["code"] == "password_change_required"


@pytest.mark.parametrize("role", ["viewer", "creator"])
def test_manifest_real_sessions_keep_auth_and_write_guards(anonymous_client, repository, role):
    client = anonymous_client
    _setup(client)
    pipe = repository.create_aigc_pipeline(AigcPipelineCreate(
        name="preview", definition=definition({"local_asset_ids": {}}),
    ))
    path = f"/api/aigc/pipelines/{pipe.id}/model3d-previews"
    assert client.post(path, json={"asset_ids": []}).status_code == 200
    created = client.post("/api/admin/users", json={
        "username": role, "display_name": role, "password": "temporary password 123", "role": role,
    })
    assert created.status_code == 201
    client.post("/api/auth/logout")
    assert client.post(path, json={"asset_ids": []}).status_code == 401
    assert client.post("/api/auth/login", json={"username": role, "password": "temporary password 123"}).status_code == 200
    assert client.post(path, json={"asset_ids": []}).status_code == 403
    assert client.post("/api/auth/change-password", json={
        "current_password": "temporary password 123", "new_password": "permanent password 456",
    }).status_code == 200
    assert client.post(path, json={"asset_ids": []}).status_code == 200
    if role == "viewer":
        assert client.put(f"/api/aigc/pipelines/{pipe.id}/assets/output/model3d-cover").status_code == 403
        assert client.post(f"/api/aigc/pipelines/{pipe.id}/runs", json={}).status_code == 403
