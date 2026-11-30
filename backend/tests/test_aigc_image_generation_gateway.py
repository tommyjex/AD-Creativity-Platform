from __future__ import annotations

import asyncio
import json
import logging
from io import BytesIO

import httpx
import pytest
from byteplussdkarkruntime import Ark
from PIL import Image
from pydantic import ValidationError
from test_aigc_gateway import (
    FakeAigcGeneration, LayerResultDownloader, create_layer_source, create_persisted_task,
)
from test_image_generation import _settings

from backend.app.core.logging import JsonStdoutFormatter, log_event
from backend.app.schemas import AigcTaskType, AssetType, ToolAssetRole
from backend.app.schemas.aigc import (
    AIGC_SEEDREAM_55_MODEL,
    AIGC_SEEDREAM_FLASH_MODEL,
    AIGC_SEEDREAM_PRO_MODEL,
)
from backend.app.services.aigc_gateway import AigcGatewayError, AigcModelGateway
from backend.app.services.assets import DownloadedAsset, StoredAssetInput
from backend.app.services.generation import ModelArkGenerationService
from backend.app.services.modelark import (
    BytePlusModelArkAdapter,
    MockModelArkAdapter,
    ModelArkProviderError,
    ProjectImageGenerationRequest,
)


def png_bytes(kind="rgba"):
    image = Image.new("RGBA" if kind in {"rgba", "opaque_alpha"} else "RGB", (3, 1))
    if kind == "rgba":
        image.putdata([(12, 34, 56, 0), (78, 90, 12, 128), (34, 56, 78, 255)])
    elif kind == "opaque_alpha":
        image.putdata([(12, 34, 56, 255)] * 3)
    elif kind == "palette":
        image = Image.new("P", (3, 1))
        image.putpalette([12, 34, 56, 78, 90, 12, 34, 56, 78] + [0] * 759)
        image.putdata([0, 1, 2])
        image.info["transparency"] = bytes([0, 128, 255])
    output = BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


class BytesDownloader:
    def __init__(self, content):
        self.content = content
        self.calls = []

    async def fetch(self, url, *, expected_mime_type=None):
        self.calls.append(url)
        return DownloadedAsset(self.content, "image/png")


def test_seedream55_decomposition_sdk_and_persistence(repository, test_asset_storage):
    create_layer_source(repository, test_asset_storage)
    test_asset_storage.downloader = LayerResultDownloader()
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"data": [
            {"url": "https://provider.example/base.png", "z_index": 0},
            {"url": "https://provider.example/layer.png", "z_index": 1,
             "name": "Subject", "description": "Foreground",
             "bounding_box": {"absolute": [32, 40, 160, 168],
                              "normalized": [62, 78, 312, 328]}},
        ]})

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        ark = Ark(api_key="offline-only", http_client=http_client, max_retries=0)
        generation = ModelArkGenerationService(BytePlusModelArkAdapter(_settings(), client=ark))
        gateway = AigcModelGateway(repository, generation, test_asset_storage)
        task = create_persisted_task(repository, AigcTaskType.LAYER_DECOMPOSITION, {
            "model": AIGC_SEEDREAM_55_MODEL, "operation": "layer_decomposition",
            "source_asset_id": "source-image",
        })
        result = asyncio.run(gateway.execute(task)).result
    assert len(requests) == 1
    assert requests[0] == {
        "model": AIGC_SEEDREAM_55_MODEL, "layer_decomposition": True,
        "layer_decomposition_options": {"max_images": 17},
        "image": test_asset_storage.signed_access_url(repository.get_asset("source-image")),
        "size": "auto", "output_format": "png", "response_format": "url", "watermark": False,
    }
    snapshot = result.layer_set
    assert snapshot and len(snapshot.layers) == 1
    assert snapshot.layers[0].bbox_absolute == (32, 40, 160, 168)
    assert repository.get_asset(snapshot.layers[0].asset_id).mime_type == "image/png"


@pytest.mark.parametrize(
    "model,mode,background",
    [
        (AIGC_SEEDREAM_PRO_MODEL, "basic", None),
        (AIGC_SEEDREAM_FLASH_MODEL, "basic", None),
        (AIGC_SEEDREAM_55_MODEL, "basic", "opaque"),
        (AIGC_SEEDREAM_55_MODEL, "rgba", "transparent"),
    ],
)
@pytest.mark.parametrize("image_count", [0, 1, 10])
def test_sdk_serializes_generation_matrix_without_billing(model, mode, background, image_count):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"data": [{"url": "https://provider.test/output.png"}]})

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        ark = Ark(api_key="offline-only", http_client=http_client, max_retries=0)
        adapter = BytePlusModelArkAdapter(_settings(), client=ark)
        urls = [f"https://reference.test/{index}.jpg" for index in range(image_count)]
        request = ProjectImageGenerationRequest(
            project_id="offline",
            model=model,
            operation="image_to_image" if urls else "text_to_image",
            generation_mode=mode,
            output_format="jpeg",
            prompt="private prompt",
            source_image_url=urls[0] if urls else None,
            reference_image_urls=urls[1:],
        )
        result = asyncio.run(adapter.generate_project_image(request))
    assert len(requests) == 1
    body = json.loads(requests[0].content)
    assert requests[0].url.path == "/api/v3/images/generations"
    assert body["model"] == model
    assert body["output_format"] == ("png" if mode == "rgba" else "jpeg")
    assert body["response_format"] == "url"
    assert body["watermark"] is False
    if background is None:
        assert "background" not in body
    else:
        assert body["background"] == background
    if urls:
        assert body["image"] == (urls[0] if len(urls) == 1 else urls)
    else:
        assert "image" not in body
    assert not {"extra_body", "layer_decomposition"} & body.keys()
    for field in ("sequential_image_generation", "sequential_image_generation_options", "tools"):
        if model == AIGC_SEEDREAM_55_MODEL:
            assert field not in body
        else:
            assert body[field] is None  # Existing SDK 5.0 serialization is unchanged.
    assert body.get("stream", False) is False
    assert result.metadata["generation_mode"] == mode
    assert result.metadata["background"] == background
    assert result.metadata["format"] == body["output_format"]


@pytest.mark.parametrize("images", [
    {"source_image_url": "https://reference.test/image.jpg"},
    {"reference_image_urls": ["https://reference.test/image.jpg"]},
])
def test_provider_rejects_text_generation_with_any_images(images):
    with pytest.raises(ValidationError, match="must not include"):
        ProjectImageGenerationRequest(
            project_id="offline", model=AIGC_SEEDREAM_55_MODEL,
            operation="text_to_image", prompt="private", **images,
        )


@pytest.mark.parametrize("model", [AIGC_SEEDREAM_PRO_MODEL, AIGC_SEEDREAM_FLASH_MODEL])
def test_provider_rejects_rgba_without_model_upgrade(model):
    with pytest.raises(ValidationError, match="requires Seedream 5.5"):
        ProjectImageGenerationRequest(
            project_id="offline", model=model, operation="text_to_image",
            generation_mode="rgba", prompt="private",
        )


def test_sdk_rgba_provider_failure_logs_safe_fields_only(caplog):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(400, json={"error": {
            "code": "InvalidParameter", "request_id": "request-safe",
            "message": "private prompt https://provider.test/?signature=private secret=private",
        }})

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        ark = Ark(api_key="offline-only", http_client=http_client, max_retries=0)
        adapter = BytePlusModelArkAdapter(_settings(), client=ark)
        request = ProjectImageGenerationRequest(
            project_id="offline", model=AIGC_SEEDREAM_55_MODEL,
            operation="text_to_image", generation_mode="rgba", prompt="private prompt",
        )
        with caplog.at_level(logging.INFO), pytest.raises(ModelArkProviderError) as error:
            asyncio.run(adapter.generate_project_image(request))
    assert len(calls) == 1
    assert "private" not in error.value.safe_detail()
    formatter = JsonStdoutFormatter(service="test", environment="test")
    local_output = "\n".join(formatter.format(record) for record in caplog.records)
    assert "private" not in local_output
    failed = [
        json.loads(formatter.format(record))
        for record in caplog.records
        if getattr(record, "structured_outcome", None) == "failed"
    ]
    assert failed[-1]["model"] == AIGC_SEEDREAM_55_MODEL
    assert failed[-1]["generation_mode"] == "rgba"
    assert failed[-1]["background"] == "transparent"
    assert failed[-1]["provider_code"] == "InvalidParameter"


def test_gateway_service_mock_mode_isolation(repository, test_asset_storage):
    class CapturingMock(MockModelArkAdapter):
        def __init__(self):
            super().__init__(_settings())
            self.requests = []

        async def generate_project_image(self, request):
            self.requests.append(request)
            return await super().generate_project_image(request)

    adapter = CapturingMock()
    generation = ModelArkGenerationService(adapter)
    gateway = AigcModelGateway(repository, generation, test_asset_storage)
    test_asset_storage.downloader = BytesDownloader(png_bytes())
    outputs = []
    for mode in ("rgba", "basic"):
        task = create_persisted_task(repository, AigcTaskType.TEXT_TO_IMAGE, {
            "model": AIGC_SEEDREAM_55_MODEL, "operation": "text_to_image",
            "generation_mode": mode, "format": "jpeg", "prompt": "private",
        })
        result = asyncio.run(gateway.execute(task)).result
        outputs.append(result.assets[0])
    assert [request.generation_mode for request in adapter.requests] == ["rgba", "basic"]
    assert [request.background for request in adapter.requests] == ["transparent", "opaque"]
    assert [request.output_format.value for request in adapter.requests] == ["png", "jpeg"]
    assert [output.metadata["background"] for output in outputs] == ["transparent", "opaque"]
    assert outputs[0].metadata["has_transparency"] is True
    assert "warning" not in outputs[0].metadata
    assert test_asset_storage.downloader.calls[0] != test_asset_storage.downloader.calls[1]


@pytest.mark.parametrize("kind,has_alpha,transparent", [
    ("rgba", True, True), ("palette", True, True),
    ("opaque_alpha", True, False), ("rgb", False, False),
])
def test_rgba_transfer_original_preview_download_keep_png_bytes(
    kind, has_alpha, transparent, client, repository, test_asset_storage, monkeypatch,
):
    content = png_bytes(kind)
    test_asset_storage.downloader = BytesDownloader(content)
    asset = asyncio.run(test_asset_storage.upload_assets_from_sources(repository, [
        StoredAssetInput(
            type=AssetType.GENERATED_IMAGE, tool_asset_role=ToolAssetRole.OUTPUT,
            source_url="https://provider.test/output.png?signature=private",
            mime_type="image/png", inspect_image_transparency=True,
            metadata={"model": AIGC_SEEDREAM_55_MODEL, "operation": "text_to_image",
                      "generation_mode": "rgba", "background": "transparent", "format": "png"},
        ),
    ]))[0]
    assert asset.metadata["has_alpha"] is has_alpha
    assert asset.metadata["has_transparency"] is transparent
    if transparent:
        assert "warning" not in asset.metadata
    else:
        assert asset.metadata["warning"] == "rgba_transparency_unverified"
    assert test_asset_storage.client.objects[asset.object_key] == content
    assert asyncio.run(test_asset_storage.read_asset_content(asset)) == content
    original_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        "backend.app.api.routes.httpx.AsyncClient",
        lambda **kwargs: original_async_client(
            transport=httpx.MockTransport(lambda request: httpx.Response(
                200, content=content, headers={"content-type": "image/png"},
            )),
            follow_redirects=kwargs.get("follow_redirects", False),
            timeout=kwargs.get("timeout"),
        ),
    )
    for suffix in ("", "?download=1"):
        response = client.get(f"/api/assets/{asset.id}/content{suffix}")
        assert response.status_code == 200
        assert response.content == content
        assert response.headers["content-type"] == "image/png"
        with Image.open(BytesIO(response.content)) as image:
            if transparent:
                assert list(image.convert("RGBA").getchannel("A").get_flattened_data()) == [0, 128, 255]


@pytest.mark.parametrize("kind", ["rgb", "opaque_alpha"])
def test_gateway_warning_keeps_rgba_usable_without_retry(kind, repository, test_asset_storage):
    generation = FakeAigcGeneration()
    test_asset_storage.downloader = BytesDownloader(png_bytes(kind))
    task = create_persisted_task(repository, AigcTaskType.TEXT_TO_IMAGE, {
        "model": AIGC_SEEDREAM_55_MODEL, "operation": "text_to_image",
        "generation_mode": "rgba", "format": "jpeg", "prompt": "private",
    })
    result = asyncio.run(AigcModelGateway(repository, generation, test_asset_storage).execute(task)).result
    assert len(generation.image_requests) == 1
    assert result.assets[0].available is True
    assert result.assets[0].metadata["warning"] == "rgba_transparency_unverified"
    assert generation.image_requests[0]["output_format"].value == "png"


@pytest.mark.parametrize("failure", ["decode", "database", "output_relation"])
def test_rgba_failures_clean_up_and_do_not_leak(failure, repository, test_asset_storage, monkeypatch):
    generation = FakeAigcGeneration()
    test_asset_storage.downloader = BytesDownloader(
        b"\x89PNG\r\n\x1a\nbroken" if failure == "decode" else png_bytes(),
    )
    task = create_persisted_task(repository, AigcTaskType.TEXT_TO_IMAGE, {
        "model": AIGC_SEEDREAM_55_MODEL, "operation": "text_to_image",
        "generation_mode": "rgba", "prompt": "private prompt",
    })

    def fail(*args, **kwargs):
        raise RuntimeError("private prompt https://provider.test/image?signature=private")

    if failure == "database":
        monkeypatch.setattr(repository, "create_assets", fail)
    elif failure == "output_relation":
        monkeypatch.setattr(repository, "add_aigc_task_assets", fail)
    with pytest.raises(AigcGatewayError) as error:
        asyncio.run(AigcModelGateway(repository, generation, test_asset_storage).execute(task))
    assert test_asset_storage.client.objects == {}
    if failure == "decode":
        assert error.value.error.code == "output_image_decode_failed"
        assert test_asset_storage.client.puts == []
    elif failure == "database":
        assert error.value.error.code == "asset_persistence_failed"
        assert "private" not in error.value.error.message
    else:
        assert test_asset_storage.client.deletes
        assert error.value.error.code == "output_recording_failed"
        assert "private" not in error.value.error.message


@pytest.mark.parametrize("params", [
    {"model": AIGC_SEEDREAM_PRO_MODEL, "generation_mode": "rgba"},
    {"model": AIGC_SEEDREAM_55_MODEL, "generation_mode": "rgba", "background": "opaque"},
    {"model": AIGC_SEEDREAM_55_MODEL, "operation": "image_to_image"},
    {"model": AIGC_SEEDREAM_55_MODEL, "reference_asset_ids": ["unused"]},
])
def test_gateway_rejects_illegal_image_combinations_before_provider(
    params, repository, test_asset_storage,
):
    generation = FakeAigcGeneration()
    task = create_persisted_task(repository, AigcTaskType.TEXT_TO_IMAGE, {
        "prompt": "private", **params,
    })
    with pytest.raises(AigcGatewayError):
        asyncio.run(AigcModelGateway(repository, generation, test_asset_storage).execute(task))
    assert generation.image_requests == []
    assert test_asset_storage.client.puts == []


def test_gateway_rgba_ordinary_references_keep_order(repository, test_asset_storage):
    from backend.app.schemas import AssetCreate, AssetRole, Status

    references = [
        repository.create_asset(AssetCreate(
            id="source-image" if index == 0 else f"ordinary-reference-{index}",
            type=AssetType.UPLOADED_IMAGE, asset_role=AssetRole.PUBLIC,
            tool_asset_role=ToolAssetRole.INPUT,
            status=Status.SUCCEEDED, mime_type="image/jpeg",
            object_key=f"ordinary-{index}.jpg",
        ))
        for index in range(10)
    ]
    generation = FakeAigcGeneration()
    test_asset_storage.downloader = BytesDownloader(png_bytes())
    task = create_persisted_task(repository, AigcTaskType.IMAGE_TO_IMAGE, {
        "model": AIGC_SEEDREAM_55_MODEL, "operation": "image_to_image",
        "generation_mode": "rgba", "background": "transparent",
        "prompt": "private", "reference_asset_ids": [asset.id for asset in references],
    })
    asyncio.run(AigcModelGateway(repository, generation, test_asset_storage).execute(task))
    request = generation.image_requests[0]
    urls = [test_asset_storage.signed_access_url(asset) for asset in references]
    assert request["source_image_url"] == urls[0]
    assert request["reference_image_urls"] == urls[1:]
    assert request["generation_mode"] == "rgba"


def test_image_logging_whitelist_and_stdout_redaction(caplog):
    logger = logging.getLogger("offline.image")
    with caplog.at_level(logging.INFO):
        log_event(
            logger, "image.generation", outcome="failed",
            model=AIGC_SEEDREAM_55_MODEL, operation="text_to_image",
            generation_mode="rgba", background="transparent", format="png",
            has_alpha=True, has_transparency=False,
            warning="rgba_transparency_unverified",
            prompt="private prompt", signed_url="https://test/?signature=private",
            raw_response="private raw",
            exception=RuntimeError("private raw https://test/?signature=private"),
        )
    record = caplog.records[-1]
    payload = json.loads(JsonStdoutFormatter(service="test", environment="test").format(record))
    assert payload["generation_mode"] == "rgba"
    assert payload["background"] == "transparent"
    assert payload["has_alpha"] is True
    assert payload["has_transparency"] is False
    assert payload["warning"] == "rgba_transparency_unverified"
    assert "private" not in json.dumps(payload)
    tls = json.loads(JsonStdoutFormatter(
        service="test", environment="test", include_tls_exception_details=True,
    ).format(record))
    assert "private raw" in tls["exception_message"]
