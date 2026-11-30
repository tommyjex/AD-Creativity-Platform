from __future__ import annotations

from copy import deepcopy
from hashlib import sha256

import httpx
import pytest

from backend.app.repositories.aigc_model_output import (
    materialize_model_output_definition,
)
from backend.app.schemas import (
    AigcPipelineDefinitionV2,
    AigcResultAsset,
    AigcTaskMetrics,
    AigcTaskResult,
    AigcTaskType,
    AssetType,
    Status,
    ToolAssetRole,
)
from backend.app.services.aigc_executor import AigcPipelineRuntime
from backend.app.services.aigc_gateway import (
    AIGC_IMAGE_EXECUTOR_VERSION,
    AIGC_LLM_EXECUTOR_VERSION,
    AIGC_VIDEO_ENHANCEMENT_EXECUTOR_VERSION,
    AIGC_VIDEO_EXECUTOR_VERSION,
    AIGC_VIDEO_FACE_BLUR_EXECUTOR_VERSION,
    AIGC_VIDEO_SUBTITLE_EXTRACTION_EXECUTOR_VERSION,
    AigcGatewayExecution,
)
from backend.app.services.assets import AigcVideoSubtitleAssetInput
from backend.tests import test_aigc_modality_controlled_acceptance as controlled
from backend.tests.test_aigc_executor import (
    create_image_asset,
    create_media_asset,
    edge,
    image_layer_payload,
    layer_set_payload,
    node,
)
from backend.tests.test_aigc_modality_controlled_acceptance import (
    controlled_api,  # noqa: F401 - register the existing pytest fixture
)
from backend.tests.test_aigc_model_output_executor import _create_asset

SRT = "1\n00:00:00,000 --> 00:00:01,500\nControlled subtitle.\n"
FAMILIES = [
    ("llm", "text"),
    ("image_to_image", "image"),
    ("text_to_image", "image"),
    ("video_generation", "video"),
    ("video_enhancement", "video"),
    ("video_face_blur", "video"),
    ("video_subtitle_extraction", "subtitle"),
]
VERSIONS = {
    AigcTaskType.LLM: AIGC_LLM_EXECUTOR_VERSION,
    AigcTaskType.TEXT_TO_IMAGE: AIGC_IMAGE_EXECUTOR_VERSION,
    AigcTaskType.IMAGE_TO_IMAGE: AIGC_IMAGE_EXECUTOR_VERSION,
    AigcTaskType.VIDEO_GENERATION: AIGC_VIDEO_EXECUTOR_VERSION,
    AigcTaskType.VIDEO_ENHANCEMENT: AIGC_VIDEO_ENHANCEMENT_EXECUTOR_VERSION,
    AigcTaskType.VIDEO_FACE_BLUR: AIGC_VIDEO_FACE_BLUR_EXECUTOR_VERSION,
    AigcTaskType.VIDEO_SUBTITLE_EXTRACTION: AIGC_VIDEO_SUBTITLE_EXTRACTION_EXECUTOR_VERSION,
}


class ConfigurationGateway(controlled.ControlledGateway):
    def __init__(self, asset_storage):
        super().__init__(asset_storage)
        self.tasks = []
        self.repository = None
        self.output_asset_id = None

    async def execute(self, task):
        assert task.type in VERSIONS, f"unexpected provider task: {task.type}"
        self.tasks.append(task.model_copy(deep=True))
        self.calls.append(
            {
                "node_id": task.node_id,
                "task_id": task.task_id,
                "type": task.type.value,
                "provider": "controlled-mock",
            }
        )
        if task.type == AigcTaskType.LLM:
            text = f"controlled:{task.params['prompt']}"
            result = AigcTaskResult(
                kind="text",
                text=text,
                text_digest=sha256(text.encode()).hexdigest(),
            )
        else:
            if task.type == AigcTaskType.VIDEO_SUBTITLE_EXTRACTION:
                asset = self.asset_storage.store_aigc_video_subtitles(
                    self.repository,
                    AigcVideoSubtitleAssetInput(
                        srt_text=SRT,
                        pipeline_id=task.pipeline_id,
                        run_id=task.run_id,
                        node_id=task.node_id,
                        task_id=task.task_id,
                        input_asset_id=task.params["input_asset_id"],
                        provider_task_id="controlled-ocr",
                        segment_count=1,
                        executor_version=VERSIONS[task.type],
                    ),
                )
                self.output_asset_id = asset.id
            else:
                asset = self.repository.get_asset(self.output_asset_id)
            result = AigcTaskResult(
                kind="assets",
                assets=[
                    AigcResultAsset(
                        asset_id=asset.id,
                        ordinal=0,
                        mime_type=asset.mime_type,
                        download_url=f"/api/assets/{asset.id}/content",
                    )
                ],
            )
        return AigcGatewayExecution(
            result=result,
            metrics=AigcTaskMetrics(duration_ms=1, cost_tokens=0),
            executor_version=VERSIONS[task.type],
        )


@pytest.fixture
def configuration_api(request, monkeypatch):
    runtimes = []
    async_client = httpx.AsyncClient
    storage = request.getfixturevalue("test_asset_storage")

    def content_handler(request):
        assert request.url.host == "local-assets.tos.local"
        content = storage.client.objects[request.url.path.lstrip("/")]
        return httpx.Response(200, content=content)

    monkeypatch.setattr(
        "backend.app.api.routes.httpx.AsyncClient",
        lambda **kwargs: async_client(
            transport=httpx.MockTransport(content_handler), **kwargs
        ),
    )

    def runtime_factory(repository, gateway):
        assert isinstance(gateway, ConfigurationGateway)
        gateway.repository = repository
        runtime = AigcPipelineRuntime(repository, gateway)
        runtimes.append(runtime)
        return runtime

    # Patch before the reused fixture enters TestClient's lifespan. The worker
    # remains real; only its gateway/factory are controlled, with no paid clients.
    monkeypatch.setattr(controlled, "ControlledGateway", ConfigurationGateway)
    monkeypatch.setattr(controlled, "AigcPipelineRuntime", runtime_factory)
    api = request.getfixturevalue("controlled_api")
    assert len(runtimes) == 1
    yield api


def _inputs(repository):
    for suffix in ("local", "wired"):
        create_image_asset(repository, f"image-{suffix}")
        create_media_asset(repository, f"video-{suffix}", AssetType.UPLOADED_VIDEO)
        create_media_asset(repository, f"audio-{suffix}", AssetType.UPLOADED_AUDIO)


def _definition(family, output, wired):
    config = {}
    bindings = []
    expected = {}
    suffix = "wired" if wired else "local"
    if family in {"llm", "image_to_image", "text_to_image", "video_generation"}:
        config["local_prompt"] = "local prompt"
        bindings.append(("prompt", "text", {"text": "wired prompt"}, "prompt"))
        expected["prompt"] = f"{suffix} prompt"
    if family in {"llm", "image_to_image"}:
        config["local_asset_ids"] = {"image": ["image-local"]}
        bindings.append(("image", "image", {"asset_id": "image-wired"}, "image"))
        expected[
            "input_image_asset_id" if family == "llm" else "reference_asset_ids"
        ] = f"image-{suffix}" if family == "llm" else [f"image-{suffix}"]
    elif family == "video_generation":
        config.update(
            {
                "model": "doubao-seedance-2-5-260628",
                "generation_mode": "multimodal_reference",
                "local_asset_ids": {
                    "reference_images": ["image-local"],
                    "reference_videos": ["video-local"],
                    "reference_audios": ["audio-local"],
                },
            }
        )
        for modality in ("image", "video", "audio"):
            port = f"reference_{modality}s"
            bindings.append(
                (
                    modality,
                    modality,
                    {"asset_id": f"{modality}-wired"},
                    port,
                )
            )
            expected[f"reference_{modality}_asset_ids"] = [f"{modality}-{suffix}"]
    elif family in {
        "video_enhancement",
        "video_face_blur",
        "video_subtitle_extraction",
    }:
        config["local_asset_ids"] = {"video": ["video-local"]}
        bindings.append(("video", "video", {"asset_id": "video-wired"}, "video"))
        expected["input_asset_id"] = f"video-{suffix}"
    nodes = [
        node("model", family, 300, config=config),
        node("manual", output, 1100, config={"title": "Manual downstream"}),
    ]
    edges = [edge("manual-edge", "model", output, "manual", output)]
    if wired:
        for source, modality, source_config, port in bindings:
            source_node = node(source, modality, 0, config=source_config)
            source_node["position"]["y"] = len(nodes) * 220
            nodes.append(source_node)
            edges.append(edge(f"wire-{source}", source, modality, "model", port))
    return {
        "schemaVersion": 2,
        "nodes": nodes,
        "edges": edges,
        "viewport": {"x": 12, "y": 24, "zoom": 0.72},
    }, expected


def _get_pipeline(client, pipeline_id):
    response = client.get(f"/api/aigc/pipelines/{pipeline_id}")
    assert response.status_code == 200, response.text
    return response.json()


def _run_api(client, pipeline, key, start=None):
    payload = {"expected_revision": pipeline["revision"], "mode": "full"}
    if start is not None:
        payload.update(mode="from_node", start_node_id=start)
    response = client.post(
        f"/api/aigc/pipelines/{pipeline['id']}/runs",
        json=payload,
        headers={"Idempotency-Key": key},
    )
    assert response.status_code == 202, response.text
    detail = controlled._wait_for_run(client, response.json()["run"]["id"])
    assert detail["run"]["status"] == "succeeded", detail
    model = next(n for n in detail["nodes"] if n["node_id"] == "model")
    return detail, model, _get_pipeline(client, pipeline["id"])


def _managed(pipeline, output, run_id):
    generated = [
        n
        for n in pipeline["definition"]["nodes"]
        if n["config"].get("generated_by_model_node_id") == "model"
    ]
    assert len(generated) == 1, generated
    managed = generated[0]
    assert managed["type"] == output
    assert managed["config"]["generated_output_handle"] == output
    assert managed["config"]["generated_from_run_id"] == run_id
    connections = [
        e
        for e in pipeline["definition"]["edges"]
        if e["sourceNodeId"] == "model" and e["targetNodeId"] == managed["id"]
    ]
    assert len(connections) == 1
    assert connections[0]["sourceHandle"] == connections[0]["targetHandle"] == output
    return managed


@pytest.mark.parametrize("family,output", FAMILIES, ids=[f[0] for f in FAMILIES])
@pytest.mark.parametrize("wired", [False, True], ids=["direct-local", "wired-priority"])
def test_six_families_and_legacy_api_run_managed_output_and_cached_rerun(
    configuration_api,
    family,
    output,
    wired,
):
    client, repository, gateway = configuration_api
    _inputs(repository)
    if output in {"image", "video"}:
        gateway.output_asset_id = "controlled-output"
        _create_asset(
            repository,
            gateway.output_asset_id,
            AssetType.GENERATED_IMAGE
            if output == "image"
            else AssetType.STORYBOARD_VIDEO,
            f"{output}/{'png' if output == 'image' else 'mp4'}",
        )
    definition, expected = _definition(family, output, wired)
    response = client.post(
        "/api/aigc/pipelines",
        json={
            "name": f"Task8.3 {family} {wired}",
            "definition": definition,
        },
    )
    assert response.status_code == 201, response.text
    created = response.json()
    manual_before = next(
        n for n in created["definition"]["nodes"] if n["id"] == "manual"
    )
    first, first_model, after_first = _run_api(client, created, "first")
    assert first_model["status"] == "succeeded"
    assert len(first_model["attempts"]) == 1
    assert first_model["attempts"][0]["status"] == "succeeded"
    assert first_model["attempts"][0]["result"] == first_model["result"]
    assert first_model["result"]["kind"] == ("text" if output == "text" else "assets")
    assert len(gateway.tasks) == len(gateway.calls) == 1
    task = gateway.tasks[0]
    assert all(task.params[key] == value for key, value in expected.items())
    assert "local_prompt" not in task.params and "local_asset_ids" not in task.params
    assert set(task.upstream) == (
        {e["sourceNodeId"] for e in definition["edges"] if e["targetNodeId"] == "model"}
    )
    assert first["run"]["input_snapshot"]["model"].get("local_asset_ids", {}) == (
        created["definition"]["nodes"][0]["config"].get("local_asset_ids", {})
    )
    managed = _managed(after_first, output, first["run"]["id"])
    if output == "text":
        assert managed["config"]["text"] == f"controlled:{expected['prompt']}"
    else:
        assert managed["config"]["asset_id"] == gateway.output_asset_id
        asset = repository.get_asset(gateway.output_asset_id)
        assert (
            asset.status == Status.SUCCEEDED
            and asset.tool_asset_role == ToolAssetRole.OUTPUT
        )
        assert first_model["result"]["assets"][0]["asset_id"] == asset.id
        assert first_model["result"]["assets"][0]["available"] is True
        if output == "subtitle":
            content = client.get(f"/api/assets/{asset.id}/content")
            assert content.status_code == 200, content.text
            assert content.content.decode("utf-8") == SRT
    assert after_first["revision"] == created["revision"] + 1
    assert first["run"]["definition_snapshot"] == created["definition"]
    assert (
        next(n for n in after_first["definition"]["nodes"] if n["id"] == "manual")
        == manual_before
    )
    assert all(
        e in after_first["definition"]["edges"] for e in created["definition"]["edges"]
    )

    # Persist user edits and an additional output consumer before cache reuse.
    edited = deepcopy(after_first["definition"])
    edited_managed = next(n for n in edited["nodes"] if n["id"] == managed["id"])
    edited_managed.update(
        position={"x": 820, "y": 460},
        size={"width": 310, "height": 230},
        custom_name="User managed output",
    )
    edited_managed["config"]["title"] = "User output title"
    edited["nodes"].append(node("extra-manual", output, 1450))
    edited["edges"].append(
        edge("extra-edge", managed["id"], output, "extra-manual", output)
    )
    if wired:
        dormant = next(n for n in edited["nodes"] if n["id"] == "model")["config"]
        if "prompt" in expected:
            dormant["local_prompt"] = "changed dormant prompt"
        if dormant.get("local_asset_ids"):
            dormant["local_asset_ids"] = {
                port: [asset_id.replace("-local", "-wired") for asset_id in ids]
                for port, ids in dormant["local_asset_ids"].items()
            }
    update = client.put(
        f"/api/aigc/pipelines/{created['id']}",
        json={
            "name": created["name"],
            "expected_revision": after_first["revision"],
            "definition": edited,
        },
    )
    assert update.status_code == 200, update.text
    saved = update.json()
    second, cached, after_second = _run_api(client, saved, "cached", managed["id"])
    restored = _managed(after_second, output, second["run"]["id"])
    assert restored["id"] == managed["id"]
    assert restored["position"] == edited_managed["position"]
    assert restored["size"] == edited_managed["size"]
    assert restored["custom_name"] == edited_managed["custom_name"]
    assert restored["config"]["title"] == "User output title"
    assert restored["config"].get("asset_id") == managed["config"].get("asset_id")
    assert restored["config"].get("text") == managed["config"].get("text")
    assert cached["status"] == "reused"
    assert cached["attempts"] == [] and cached["current_task_id"] is None
    assert cached["input_hash"] == first_model["input_hash"]
    assert cached["result"] == first_model["result"]
    assert len(gateway.tasks) == len(gateway.calls) == 1
    assert all(call["provider"] == "controlled-mock" for call in gateway.calls)
    assert after_second["definition"]["edges"] == saved["definition"]["edges"]
    assert after_second["definition"]["viewport"] == saved["definition"]["viewport"]
    assert len(after_second["definition"]["nodes"]) == len(saved["definition"]["nodes"])
    assert (
        next(n for n in after_second["definition"]["nodes"] if n["id"] == "manual")
        == manual_before
    )
    assert after_second["revision"] == saved["revision"] + 1
    assert second["run"]["definition_snapshot"] == saved["definition"]
    assert client.get(f"/api/aigc/runs/{first['run']['id']}").json() == first


def _layer_result(kind, with_assets, with_selected=False):
    payload = {"kind": kind}
    if kind in {"layer_set", "layer_canvas", "layer_composite"} or with_selected:
        payload["layer_set"] = layer_set_payload()
    if kind == "image_layer" or with_selected:
        payload["image_layer"] = image_layer_payload()
    if kind == "edited_layer":
        payload["edited_layer"] = image_layer_payload(asset_id="edited-asset")
    if with_assets:
        payload["assets"] = [
            {"asset_id": "primary-image", "ordinal": 0, "mime_type": "image/png"},
            {"asset_id": "layer-asset", "ordinal": 1, "mime_type": "image/png"},
        ]
    return AigcTaskResult.model_validate(payload)


LAYER_SHAPES = [
    (kind, assets, selected)
    for kind in (
        "layer_set",
        "layer_canvas",
        "layer_composite",
        "image_layer",
        "edited_layer",
    )
    for assets in (False, True)
    for selected in (False, True)
    if kind != "layer_composite" or assets
]


@pytest.mark.parametrize("source_type", ["text_to_image", "image_to_image"])
@pytest.mark.parametrize(
    "kind,with_assets,with_selected",
    LAYER_SHAPES,
    ids=[
        f"{kind}-assets{assets}-selected{selected}"
        for kind, assets, selected in LAYER_SHAPES
    ],
)
def test_structured_layer_results_never_materialize_primary_image(
    source_type,
    kind,
    with_assets,
    with_selected,
):
    definition = AigcPipelineDefinitionV2.model_validate(
        {
            "schemaVersion": 2,
            "nodes": [node("model", source_type, 300), node("manual", "image", 1100)],
            "edges": [edge("manual-edge", "model", "image", "manual", "image")],
        }
    )
    before = definition.model_dump(mode="json", by_alias=True)
    result = _layer_result(kind, with_assets, with_selected)
    materialized = materialize_model_output_definition(
        definition,
        source_node_id="model",
        run_id="layer-run",
        result=result,
    )
    assert not materialized.changed
    assert materialized.reason == "result_unavailable"
    assert materialized.node_id is None
    assert materialized.definition.model_dump(mode="json", by_alias=True) == before
    assert definition.model_dump(mode="json", by_alias=True) == before


@pytest.mark.parametrize("source_type", ["text_to_image", "image_to_image"])
def test_assets_result_materializes_only_primary_image_not_embedded_layers(source_type):
    definition = AigcPipelineDefinitionV2.model_validate(
        {
            "schemaVersion": 2,
            "nodes": [node("model", source_type, 300)],
            "edges": [],
        }
    )
    result = _layer_result("assets", True, True)
    result.assets.reverse()
    materialized = materialize_model_output_definition(
        definition,
        source_node_id="model",
        run_id="asset-run",
        result=result,
    )
    assert materialized.changed
    generated = next(
        n for n in materialized.definition.nodes if n.id == materialized.node_id
    )
    assert (
        generated.type.value == "image" and generated.config.asset_id == "primary-image"
    )
    assert len(materialized.definition.nodes) == 2
    assert len(materialized.definition.edges) == 1
