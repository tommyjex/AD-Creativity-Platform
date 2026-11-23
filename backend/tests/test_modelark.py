from __future__ import annotations

import asyncio
import json
import logging
import re
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

import backend.app.services.modelark as modelark_module
import backend.app.services.prompt_optimization as prompt_optimization_module
from backend.app.core.config import Settings
from backend.app.core.logging import JsonStdoutFormatter
from backend.app.core.tls_logging import TlsLogHandler
from backend.app.prompts import load_seedream_image_prompt
from backend.app.schemas import (
    AigcGeneratedMediaNamingRequest,
    AigcPromptOptimizeRequest,
    AigcSeedreamPromptOptimizationResult,
    Brief,
    Stage,
    Status,
    StoryboardShotCreate,
    TargetLanguage,
)
from backend.app.schemas.tool_task import (
    ToolVideoGenerationRequest as ToolTaskVideoGenerationRequest,
)
from backend.app.services.generation import (
    ModelArkGenerationService,
    StoryboardGenerationResult,
)
from backend.app.services.modelark import (
    AigcImagePromptOptimizationRequest,
    AigcImagePromptOptimizationResult,
    AigcTextGenerationRequest,
    BytePlusModelArkAdapter,
    CharacterGenerationRequest,
    CharacterImageEditRequest,
    CharacterImageRegenerateRequest,
    GeneratedTextResult,
    HybridModelArkAdapter,
    ImagePromptGenerationRequest,
    MockModelArkAdapter,
    ModelArkProviderError,
    ModelArkStreamEvent,
    ModelArkTextParseError,
    SeedanceVideoGenerationRequest,
    TextGenerationRequest,
    ToolVideoGenerationRequest,
    VideoEditRequest,
    VideoGenerationRequest,
    VideoPromptOptimizationRequest,
    VideoPromptOptimizationShotContext,
    aigc_local_edit_mode_allowed,
)
from backend.app.video_prompt import build_single_shot_video_prompt


class FakeImagesClient:
    def __init__(self, responses: list[object] | None = None) -> None:
        self.calls: list[dict[str, object]] = []
        self.responses = list(responses or [])

    def generate(self, **kwargs):
        self.calls.append(kwargs)
        if not self.responses:
            raise RuntimeError("provider raw secret response")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


class FakeChatCompletionsClient:
    def __init__(self, responses: list[object] | None = None) -> None:
        self.calls: list[dict[str, object]] = []
        self.responses = list(responses or [])

    def create(self, **kwargs):
        self.calls.append(kwargs)
        if not self.responses:
            raise RuntimeError("provider raw secret response")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


class FakeChatClient:
    def __init__(self, responses: list[object] | None = None) -> None:
        self.completions = FakeChatCompletionsClient(responses)


class FakeResponsesClient:
    def __init__(self, responses: list[object] | None = None) -> None:
        self.calls: list[dict[str, object]] = []
        self.raw_calls: list[dict[str, object]] = []
        self.responses = list(responses or [])
        self.with_raw_response = SimpleNamespace(create=self.create_raw)

    def create(self, **kwargs):
        self.calls.append(kwargs)
        if not self.responses:
            raise RuntimeError("provider raw secret response")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    def create_raw(self, **kwargs):
        self.calls.append(kwargs)
        self.raw_calls.append(kwargs)
        if not self.responses:
            raise RuntimeError("provider raw secret response")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


class FakeRawResponse:
    def __init__(self, payload: object) -> None:
        self.payload = payload

    def json(self) -> object:
        return self.payload


class _CapturingSink:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def emit(self, event: dict[str, Any]) -> None:
        self.events.append(event)


def _capture_tls_events(monkeypatch) -> _CapturingSink:
    sink = _CapturingSink()
    monkeypatch.setattr(
        logging.getLogger(),
        "handlers",
        [
            TlsLogHandler(
                sink,  # type: ignore[arg-type]
                JsonStdoutFormatter(service="test", environment="test"),
            )
        ],
    )
    return sink


class FakeAsyncChatCompletionsClient:
    def __init__(self, chunks: list[str]) -> None:
        self.chunks = chunks

    async def create(self, **_kwargs):
        async def stream():
            for chunk in self.chunks:
                yield SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            delta=SimpleNamespace(content=chunk),
                        )
                    ]
                )

        return stream()


def _fake_async_client(chunks: list[str]) -> SimpleNamespace:
    return SimpleNamespace(
        chat=SimpleNamespace(
            completions=FakeAsyncChatCompletionsClient(chunks),
        )
    )


class FakeContentGenerationTasksClient:
    def __init__(
        self,
        create_responses: list[object] | None = None,
        get_responses: list[object] | None = None,
    ) -> None:
        self.create_calls: list[dict[str, object]] = []
        self.get_calls: list[dict[str, object]] = []
        self.create_responses = list(create_responses or [])
        self.get_responses = list(get_responses or [])

    def create(self, **kwargs):
        self.create_calls.append(kwargs)
        return self._next(self.create_responses)

    def get(self, **kwargs):
        self.get_calls.append(kwargs)
        return self._next(self.get_responses)

    @staticmethod
    def _next(responses: list[object]):
        if not responses:
            raise RuntimeError("provider raw secret response")
        response = responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


class FakeArkClient:
    def __init__(
        self,
        responses: list[object] | None = None,
        *,
        chat_responses: list[object] | None = None,
        response_responses: list[object] | None = None,
        video_create_responses: list[object] | None = None,
        video_get_responses: list[object] | None = None,
    ) -> None:
        self.images = FakeImagesClient(responses)
        self.chat = FakeChatClient(chat_responses)
        self.responses = FakeResponsesClient(response_responses)
        self.content_generation = SimpleNamespace(
            tasks=FakeContentGenerationTasksClient(
                video_create_responses,
                video_get_responses,
            )
        )


def _settings() -> Settings:
    return Settings(
        ark_api_key="test-key",
        ark_text_model="doubao-seed-evolving",
        ark_image_model="doubao-seedream-5-0-pro-260628",
        ark_video_model="doubao-seedance-2-5-260628",
        ark_video_timeout_seconds=30,
        ark_video_poll_interval_seconds=1,
    )


def _request() -> CharacterGenerationRequest:
    return CharacterGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="生成一条咖啡机广告",
            product_name="便携咖啡机",
            audience="通勤白领",
            style="自然晨光",
        ),
        story_content="用户在清晨通勤途中需要快速获得一杯高品质咖啡。",
    )


def _response(url: str):
    return SimpleNamespace(data=[SimpleNamespace(url=url)])


def _chat_response(text: str):
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=text),
            )
        ]
    )


def _responses_response(text: str):
    return SimpleNamespace(
        output=[
            SimpleNamespace(
                content=[
                    SimpleNamespace(text=text),
                ]
            )
        ]
    )


def test_character_extraction_prompt_requires_turnaround_white_background_and_ratio() -> None:
    request = CharacterGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="生成一条咖啡机广告",
            product_name="便携咖啡机",
            audience="通勤白领",
            style="自然晨光",
            aspect_ratio="16:9",
        ),
        story_content="主角：林然正在通勤路上使用便携咖啡机。",
    )

    prompt = MockModelArkAdapter.build_character_extraction_prompt(request)

    assert "人物或动物三视图" in prompt
    assert "正面、侧面、背面" in prompt
    assert "白底背景" in prompt
    assert "禁止输出具体场景" in prompt
    assert "表情演绎" in prompt
    assert "肢体动作演绎" in prompt
    assert "剧情化画面" in prompt
    assert "画面比例：16:9" in prompt


def test_character_card_image_prompt_preserves_turnaround_white_background_and_ratio() -> None:
    prompt = ModelArkGenerationService.build_character_card_image_prompt(
        "林然",
        "自然晨光广告片质感，浅色衬衫。",
        "3:4",
    )

    assert "人物或动物三视图" in prompt
    assert "正面、侧面、背面" in prompt
    assert "白底背景" in prompt
    assert "禁止添加具体场景" in prompt
    assert "表情演绎" in prompt
    assert "肢体动作演绎" in prompt
    assert "画面比例：3:4" in prompt


def test_english_character_prompts_preserve_proper_names_and_use_english_constraints() -> None:
    request = CharacterGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create a BluePeak launch ad",
            target_language=TargetLanguage.EN,
            product_name="BluePeak X1",
            audience="urban commuters",
            style="natural morning light",
            aspect_ratio="16:9",
        ),
        story_content="The protagonist is Avery Chen, who discovers BluePeak X1.",
    )

    extraction_prompt = MockModelArkAdapter.build_character_extraction_prompt(
        request
    )
    image_prompt = ModelArkGenerationService.build_character_card_image_prompt(
        "Avery Chen",
        "A confident urban commuter in a light jacket.",
        "16:9",
        TargetLanguage.EN,
    )

    for expected in [
        "Write name and description in English",
        "Avery Chen",
        "BluePeak X1",
        "front, side, and back turnaround views",
        "pure white background",
        "Aspect ratio: 16:9",
        "performed facial expressions",
        "performed body actions",
    ]:
        assert expected in extraction_prompt
    for expected in [
        "Character name: Avery Chen",
        "front, side, and back turnaround views",
        "pure white background",
        "Do not add a specific scene",
        "Aspect ratio: 16:9",
    ]:
        assert expected in image_prompt
    assert "三视图" not in image_prompt
    assert "画面比例" not in image_prompt


def test_mock_english_character_output_is_english_and_preserves_product_name() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = CharacterGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create an ad for BluePeak X1",
            target_language=TargetLanguage.EN,
            product_name="BluePeak X1",
            aspect_ratio="3:4",
        ),
        story_content="The protagonist is Avery Chen, who uses BluePeak X1.",
    )

    characters = asyncio.run(adapter.generate_characters(request))

    assert [character.name for character in characters] == ["Avery Chen"]
    description = characters[0].description
    assert "Avery Chen" in description
    assert "BluePeak X1" in description
    assert "front, side, and back" in description
    assert "pure white background" in description
    assert "Aspect ratio: 3:4" in description
    assert not re.search(r"[\u4e00-\u9fff]", description)


def test_mock_english_character_output_localizes_chinese_story_designation() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = CharacterGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create an ad for BluePeak X1",
            target_language=TargetLanguage.EN,
            product_name="BluePeak X1",
        ),
        story_content="主角：小微店主正在寻找更高效的解决方式。",
    )

    characters = asyncio.run(adapter.generate_characters(request))

    assert [character.name for character in characters] == ["Character 1"]
    assert not re.search(r"[\u4e00-\u9fff]", characters[0].description)


def test_byteplus_character_adapter_uses_english_extraction_prompt() -> None:
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                '{"characters":[{"name":"Avery Chen","description":'
                '"Avery Chen, front, side, and back turnaround views on a pure '
                'white background. Static relationship to BluePeak X1. '
                'Aspect ratio: 16:9"}]}'
            )
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = CharacterGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create a launch ad",
            target_language=TargetLanguage.EN,
            product_name="BluePeak X1",
            aspect_ratio="16:9",
        ),
        story_content="The protagonist is Avery Chen.",
    )

    result = asyncio.run(adapter.generate_characters(request))

    assert result[0].name == "Avery Chen"
    messages = str(client.chat.completions.calls[0]["messages"])
    assert "Write name and description in English" in messages
    assert "BluePeak X1" in messages
    assert "name 使用故事中的称谓" not in messages


def test_byteplus_image_prompt_uses_complete_brief_and_plain_text_output() -> None:
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                'A direct production-ready image prompt with "Move faster".'
            )
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = ImagePromptGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create a conversion-focused launch image.",
            product_name="BluePeak X1",
            selling_points=["fast iteration", "portable design"],
            audience="small business owners",
            target_platform="amazon",
            aspect_ratio="4:3",
            style="premium studio photography",
            target_language=TargetLanguage.EN,
            image_purpose="ecommerce_main",
        ),
        current_prompt="Keep the product centered.",
    )

    result = asyncio.run(adapter.generate_image_prompt(request))

    assert result.prompt == (
        'A direct production-ready image prompt with "Move faster".'
    )
    assert result.model == "doubao-seed-evolving"
    call = client.chat.completions.calls[0]
    assert call["model"] == "doubao-seed-evolving"
    assert "response_format" not in call
    messages = call["messages"]
    system = messages[0]["content"]
    user = messages[1]["content"]
    for expected in (
        "Return only one prompt",
        "never invent",
        "paired ASCII double quotes",
        "up to four supplied selling points",
        "English",
    ):
        assert expected in system
    for expected in (
        "BluePeak X1",
        "fast iteration",
        "portable design",
        "small business owners",
        "conversion-focused launch image",
        "ecommerce_main",
        "amazon",
        "4:3",
        "premium studio photography",
        '"language": "en"',
        "Keep the product centered.",
    ):
        assert expected in user


@pytest.mark.parametrize("language", [TargetLanguage.ZH, TargetLanguage.EN])
def test_mock_image_prompt_is_language_specific_and_deterministic(
    language: TargetLanguage,
) -> None:
    adapter = MockModelArkAdapter(_settings())
    request = ImagePromptGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create a product image",
            product_name="BluePeak X1",
            selling_points=["fast iteration", "portable design"],
            target_language=language,
            image_purpose="poster",
        ),
    )

    first = asyncio.run(adapter.generate_image_prompt(request))
    second = asyncio.run(adapter.generate_image_prompt(request))

    assert first == second
    assert bool(re.search(r"[\u4e00-\u9fff]", first.prompt)) == (
        language == TargetLanguage.ZH
    )
    assert first.prompt.count('"') == 4


@pytest.mark.parametrize(
    "model_output",
    [
        'Empty visible copy: ""',
        'Unclosed visible copy: "Move faster',
        'Too many: "One" "Two" "Three" "Four" "Five"',
    ],
)
def test_byteplus_image_prompt_rejects_invalid_visible_copy(
    model_output: str,
) -> None:
    client = FakeArkClient(chat_responses=[_chat_response(model_output)])
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = ImagePromptGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create a launch image.",
            product_name="BluePeak X1",
            selling_points=["fast iteration"],
            target_language=TargetLanguage.EN,
            image_purpose="poster",
        ),
    )

    with pytest.raises(
        ModelArkTextParseError,
        match="invalid visible copy",
    ):
        asyncio.run(adapter.generate_image_prompt(request))


def test_byteplus_image_prompt_accepts_no_visible_copy() -> None:
    client = FakeArkClient(
        chat_responses=[_chat_response("A clean product image without visible text.")]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = ImagePromptGenerationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="Create a launch image.",
            product_name="BluePeak X1",
            selling_points=["fast iteration"],
            target_language=TargetLanguage.EN,
            image_purpose="poster",
        ),
    )

    result = asyncio.run(adapter.generate_image_prompt(request))

    assert result.prompt == "A clean product image without visible text."


def test_byteplus_character_adapter_extracts_cards_with_text_model() -> None:
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                '{"characters":[{"name":"林然","description":"年轻创业者，穿浅色衬衫，在清晨通勤场景中使用便携咖啡机。"},{"name":"同事阿周","description":"办公室同事，商务休闲装，见证产品带来的效率变化。"}]}'
            ),
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    results = asyncio.run(adapter.generate_characters(_request()))

    assert [item.name for item in results] == ["林然", "同事阿周"]
    assert [item.sort_order for item in results] == [1, 2]
    assert "便携咖啡机" in results[0].description
    assert client.images.calls == []
    assert len(client.chat.completions.calls) == 1
    call = client.chat.completions.calls[0]
    assert call["model"] == "doubao-seed-evolving"
    assert call["response_format"] == {"type": "json_object"}
    assert call["thinking"] == {"type": "disabled"}
    assert "characters" in str(call["messages"])
    assert "品牌体验官" in str(call["messages"])


def test_byteplus_character_adapter_edits_single_character_with_source_url() -> None:
    client = FakeArkClient([_response("https://model.example/edited.png")])
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(
        adapter.edit_character_image(
            CharacterImageEditRequest(
                project_id="project-1",
                source_image_url="https://assets.example.com/character.png?signature=x",
                prompt="让角色穿浅蓝色通勤外套",
            )
        )
    )

    assert result.url == "https://model.example/edited.png"
    assert result.metadata["operation_type"] == "edit"
    assert len(client.images.calls) == 1
    call = client.images.calls[0]
    assert call["model"] == "doubao-seedream-5-0-pro-260628"
    assert call["prompt"] == "让角色穿浅蓝色通勤外套"
    assert call["image"] == "https://assets.example.com/character.png?signature=x"
    assert call["size"] == "2K"
    assert call["output_format"] == "png"
    assert call["response_format"] == "url"
    assert call["watermark"] is False


def test_byteplus_character_adapter_regenerates_single_character_from_prompt() -> None:
    client = FakeArkClient([_response("https://model.example/regenerated.png")])
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(
        adapter.regenerate_character_image(
            CharacterImageRegenerateRequest(
                project_id="project-1",
                prompt="重新生成一位更年轻的品牌体验官",
            )
        )
    )

    assert result.url == "https://model.example/regenerated.png"
    assert result.metadata["operation_type"] == "regenerate"
    assert len(client.images.calls) == 1
    call = client.images.calls[0]
    assert call["model"] == "doubao-seedream-5-0-pro-260628"
    assert call["prompt"] == "重新生成一位更年轻的品牌体验官"
    assert "image" not in call
    assert call["size"] == "2K"
    assert call["output_format"] == "png"
    assert call["response_format"] == "url"
    assert call["watermark"] is False


def test_byteplus_video_adapter_generates_seedance_video_with_references() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="video-task-1")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/generated.mp4",
                    last_frame_url="https://model.example/generated-last-frame.png",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoGenerationRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=1,
            title="通勤开场",
            description="地铁车厢内拿出便携咖啡机",
            visual_prompt="真实生活流",
            duration_seconds=3,
            status=Status.DRAFT,
        ),
        video_prompt="参考图1保持人物一致，参考视频1用于运镜。",
        aspect_ratio="9:16",
        reference_image_urls=["https://assets.example.com/image.png"],
        reference_video_urls=["https://assets.example.com/video.mp4"],
        reference_audio_urls=["https://assets.example.com/audio.mp3"],
    )

    result = asyncio.run(adapter.generate_video(request))

    assert result.url == "https://model.example/generated.mp4"
    assert result.last_frame_url == (
        "https://model.example/generated-last-frame.png"
    )
    assert result.metadata["provider"] == "volcengine-modelark"
    assert result.metadata["provider_task_id"] == "video-task-1"
    assert result.metadata["requested_duration_seconds"] == 3
    assert result.metadata["duration_seconds"] == 4
    assert result.metadata["aspect_ratio"] == "9:16"
    tasks = client.content_generation.tasks
    assert tasks.get_calls == [{"task_id": "video-task-1"}]
    call = tasks.create_calls[0]
    assert call["model"] == "doubao-seedance-2-5-260628"
    assert call["resolution"] == "720p"
    assert call["ratio"] == "9:16"
    assert call["duration"] == 4
    assert call["generate_audio"] is True
    assert call["return_last_frame"] is True
    assert call["watermark"] is False
    assert call["content"] == [
        {
            "type": "text",
            "text": "参考图1保持人物一致，参考视频1用于运镜。",
        },
        {
            "type": "image_url",
            "image_url": {"url": "https://assets.example.com/image.png"},
            "role": "reference_image",
        },
        {
            "type": "video_url",
            "video_url": {"url": "https://assets.example.com/video.mp4"},
            "role": "reference_video",
        },
        {
            "type": "audio_url",
            "audio_url": {"url": "https://assets.example.com/audio.mp3"},
            "role": "reference_audio",
        },
    ]


@pytest.mark.parametrize(
    ("model", "duration_seconds"),
    [
        ("doubao-seedance-2-5-260628", 4),
        ("doubao-seedance-2-5-260628", 30),
        ("doubao-seedance-2-0-260128", 4),
        ("doubao-seedance-2-0-260128", 15),
        ("doubao-seedance-2-0-fast-260128", 15),
        ("doubao-seedance-2-0-mini-260615", 15),
    ],
)
def test_tool_video_generation_request_accepts_model_duration_boundaries(
    model: str, duration_seconds: int
) -> None:
    request = ToolVideoGenerationRequest(
        model=model,
        prompt="生成产品视频",
        duration_seconds=duration_seconds,
        resolution="720p",
        aspect_ratio="16:9",
    )

    assert request.model == model
    assert request.duration_seconds == duration_seconds


@pytest.mark.parametrize(
    "model",
    [
        "doubao-seedance-2-5-260628",
        "doubao-seedance-2-0-260128",
        "doubao-seedance-2-0-fast-260128",
        "doubao-seedance-2-0-mini-260615",
    ],
)
def test_tool_video_generation_requests_accept_automatic_duration(model: str) -> None:
    for request_class in (
        ToolTaskVideoGenerationRequest,
        ToolVideoGenerationRequest,
    ):
        request = request_class(
            model=model,
            prompt="生成产品视频",
            duration_seconds=-1,
            resolution="720p",
            aspect_ratio="16:9",
        )

        assert request.duration_seconds == -1


def test_tool_video_generation_request_rejects_invalid_specifications() -> None:
    invalid_cases = [
        {
            "model": "doubao-seedance-1-0",
            "duration_seconds": 4,
            "resolution": "720p",
            "aspect_ratio": "16:9",
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "duration_seconds": 31,
            "resolution": "720p",
            "aspect_ratio": "16:9",
        },
        {
            "model": "doubao-seedance-2-0-fast-260128",
            "duration_seconds": 16,
            "resolution": "720p",
            "aspect_ratio": "16:9",
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "duration_seconds": -2,
            "resolution": "720p",
            "aspect_ratio": "16:9",
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "duration_seconds": 0,
            "resolution": "720p",
            "aspect_ratio": "16:9",
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "duration_seconds": 4.5,
            "resolution": "720p",
            "aspect_ratio": "16:9",
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "duration_seconds": 4,
            "resolution": "720p",
            "aspect_ratio": "2:1",
        },
    ]

    for invalid in invalid_cases:
        with pytest.raises(ValueError):
            ToolVideoGenerationRequest(prompt="生成产品视频", **invalid)


@pytest.mark.parametrize(
    ("model", "resolution"),
    [
        ("doubao-seedance-2-5-260628", "480p"),
        ("doubao-seedance-2-5-260628", "720p"),
        ("doubao-seedance-2-5-260628", "1080p"),
        ("doubao-seedance-2-0-260128", "480p"),
        ("doubao-seedance-2-0-260128", "720p"),
        ("doubao-seedance-2-0-260128", "1080p"),
        ("doubao-seedance-2-0-260128", "4k"),
        ("doubao-seedance-2-0-fast-260128", "480p"),
        ("doubao-seedance-2-0-fast-260128", "720p"),
        ("doubao-seedance-2-0-mini-260615", "480p"),
        ("doubao-seedance-2-0-mini-260615", "720p"),
    ],
)
def test_tool_video_generation_request_accepts_model_resolutions(
    model: str, resolution: str
) -> None:
    request = ToolVideoGenerationRequest(
        model=model,
        prompt="生成产品视频",
        duration_seconds=4,
        resolution=resolution,
        aspect_ratio="16:9",
    )

    assert request.resolution == resolution


@pytest.mark.parametrize(
    ("model", "resolution"),
    [
        ("doubao-seedance-2-5-260628", "4k"),
        ("doubao-seedance-2-0-fast-260128", "1080p"),
        ("doubao-seedance-2-0-fast-260128", "4k"),
        ("doubao-seedance-2-0-mini-260615", "1080p"),
        ("doubao-seedance-2-0-mini-260615", "4k"),
    ],
)
def test_tool_video_generation_request_rejects_disallowed_resolutions(
    model: str, resolution: str
) -> None:
    with pytest.raises(ValueError):
        ToolVideoGenerationRequest(
            model=model,
            prompt="生成产品视频",
            duration_seconds=4,
            resolution=resolution,
            aspect_ratio="16:9",
        )


@pytest.mark.parametrize(
    "aspect_ratio",
    ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"],
)
def test_tool_video_generation_request_accepts_supported_aspect_ratios(
    aspect_ratio: str,
) -> None:
    request = ToolVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        prompt="生成产品视频",
        duration_seconds=4,
        resolution="720p",
        aspect_ratio=aspect_ratio,
    )

    assert request.aspect_ratio == aspect_ratio


@pytest.mark.parametrize("aspect_ratio", ["2:1", "foo", "1:2"])
def test_tool_video_generation_request_rejects_unsupported_aspect_ratios(
    aspect_ratio: str,
) -> None:
    with pytest.raises(ValueError):
        ToolVideoGenerationRequest(
            model="doubao-seedance-2-5-260628",
            prompt="生成产品视频",
            duration_seconds=4,
            resolution="720p",
            aspect_ratio=aspect_ratio,
        )


def test_byteplus_adapter_generates_independent_tool_video() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="tool-video-task-1")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/tool-generated.mp4",
                    last_frame_url="https://model.example/ignored.png",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = ToolVideoGenerationRequest(
        model="doubao-seedance-2-0-fast-260128",
        prompt="在城市夜景中展示运动耳机",
        duration_seconds=-1,
        resolution="720p",
        aspect_ratio="16:9",
        reference_image_urls=["https://assets.example.com/reference.png"],
        reference_video_urls=["https://assets.example.com/reference.mp4"],
        reference_audio_urls=["https://assets.example.com/reference.mp3"],
    )

    result = asyncio.run(adapter.generate_tool_video(request))

    assert result.url == "https://model.example/tool-generated.mp4"
    assert result.last_frame_url == "https://model.example/ignored.png"
    assert result.metadata == {
        "model": "doubao-seedance-2-0-fast-260128",
        "generation_mode": "multimodal_reference",
        "provider": "volcengine-modelark",
        "provider_task_id": "tool-video-task-1",
        "provider_request_id": None,
        "prompt": "在城市夜景中展示运动耳机",
        "duration_seconds": -1,
        "aspect_ratio": "16:9",
        "resolution": "720p",
        "generate_audio": True,
        "uses_first_frame": False,
        "uses_last_frame": False,
        "reference_image_count": 1,
        "reference_video_count": 1,
        "reference_audio_count": 1,
        "status": "succeeded",
    }
    tasks = client.content_generation.tasks
    assert tasks.get_calls == [{"task_id": "tool-video-task-1"}]
    assert tasks.create_calls == [
        {
            "model": "doubao-seedance-2-0-fast-260128",
            "content": [
                {"type": "text", "text": "在城市夜景中展示运动耳机"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://assets.example.com/reference.png"},
                    "role": "reference_image",
                },
                {
                    "type": "video_url",
                    "video_url": {"url": "https://assets.example.com/reference.mp4"},
                    "role": "reference_video",
                },
                {
                    "type": "audio_url",
                    "audio_url": {"url": "https://assets.example.com/reference.mp3"},
                    "role": "reference_audio",
                },
            ],
            "resolution": "720p",
            "ratio": "16:9",
            "duration": -1,
            "generate_audio": True,
            "return_last_frame": True,
            "watermark": False,
        }
    ]


def test_byteplus_adapter_passes_resolution_and_ratio_to_provider() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="tool-video-task-2")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/tool-4k.mp4",
                    last_frame_url=None,
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = ToolVideoGenerationRequest(
        model="doubao-seedance-2-0-260128",
        prompt="展示高分辨率产品视频",
        duration_seconds=10,
        resolution="4k",
        aspect_ratio="adaptive",
    )

    result = asyncio.run(adapter.generate_tool_video(request))

    assert result.metadata["resolution"] == "4k"
    assert result.metadata["aspect_ratio"] == "adaptive"
    create_call = client.content_generation.tasks.create_calls[0]
    assert create_call["resolution"] == "4k"
    assert create_call["ratio"] == "adaptive"
    assert create_call["duration"] == 10


@pytest.mark.parametrize(
    ("seedance_request", "expected_content"),
    [
        (
            SeedanceVideoGenerationRequest(
                model="doubao-seedance-2-5-260628",
                generation_mode="text_to_video",
                prompt="纯文本生成",
                duration_seconds=4,
                resolution="1080p",
                aspect_ratio="16:9",
                generate_audio=True,
            ),
            [{"type": "text", "text": "纯文本生成"}],
        ),
        (
            SeedanceVideoGenerationRequest(
                model="doubao-seedance-2-0-260128",
                generation_mode="first_frame",
                first_frame_url="https://assets.example.com/first.png",
                duration_seconds=5,
                resolution="4k",
                aspect_ratio="adaptive",
                generate_audio=False,
            ),
            [
                {
                    "type": "image_url",
                    "image_url": {"url": "https://assets.example.com/first.png"},
                    "role": "first_frame",
                }
            ],
        ),
        (
            SeedanceVideoGenerationRequest(
                model="doubao-seedance-2-0-fast-260128",
                generation_mode="first_last_frame",
                prompt="首尾帧过渡",
                first_frame_url="https://assets.example.com/first.png",
                last_frame_url="https://assets.example.com/last.png",
                duration_seconds=6,
                resolution="720p",
                aspect_ratio="9:16",
                generate_audio=True,
            ),
            [
                {"type": "text", "text": "首尾帧过渡"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://assets.example.com/first.png"},
                    "role": "first_frame",
                },
                {
                    "type": "image_url",
                    "image_url": {"url": "https://assets.example.com/last.png"},
                    "role": "last_frame",
                },
            ],
        ),
        (
            SeedanceVideoGenerationRequest(
                model="doubao-seedance-2-0-mini-260615",
                generation_mode="multimodal_reference",
                prompt="按素材顺序生成",
                reference_image_urls=[
                    "https://assets.example.com/image-1.png",
                    "https://assets.example.com/image-2.png",
                ],
                reference_video_urls=[
                    "https://assets.example.com/video-1.mp4",
                    "https://assets.example.com/video-2.mp4",
                ],
                reference_audio_urls=[
                    "https://assets.example.com/audio-1.mp3",
                    "https://assets.example.com/audio-2.mp3",
                ],
                duration_seconds=-1,
                resolution="480p",
                aspect_ratio="21:9",
                generate_audio=False,
            ),
            [
                {"type": "text", "text": "按素材顺序生成"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://assets.example.com/image-1.png"},
                    "role": "reference_image",
                },
                {
                    "type": "image_url",
                    "image_url": {"url": "https://assets.example.com/image-2.png"},
                    "role": "reference_image",
                },
                {
                    "type": "video_url",
                    "video_url": {"url": "https://assets.example.com/video-1.mp4"},
                    "role": "reference_video",
                },
                {
                    "type": "video_url",
                    "video_url": {"url": "https://assets.example.com/video-2.mp4"},
                    "role": "reference_video",
                },
                {
                    "type": "audio_url",
                    "audio_url": {"url": "https://assets.example.com/audio-1.mp3"},
                    "role": "reference_audio",
                },
                {
                    "type": "audio_url",
                    "audio_url": {"url": "https://assets.example.com/audio-2.mp3"},
                    "role": "reference_audio",
                },
            ],
        ),
    ],
)
def test_seedance_adapter_supports_all_modes_models_and_stable_media_order(
    seedance_request: SeedanceVideoGenerationRequest,
    expected_content: list[dict[str, object]],
) -> None:
    client = FakeArkClient(
        video_create_responses=[
            SimpleNamespace(
                id=f"task-{seedance_request.generation_mode}",
                request_id=f"request-{seedance_request.generation_mode}",
            )
        ],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/generated.mp4",
                    last_frame_url=" https://model.example/tail.png?signature=private ",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(adapter.generate_seedance_video(seedance_request))

    call = client.content_generation.tasks.create_calls[0]
    assert call["content"] == expected_content
    assert call["model"] == seedance_request.model
    assert call["resolution"] == seedance_request.resolution
    assert call["ratio"] == seedance_request.aspect_ratio
    assert call["duration"] == seedance_request.duration_seconds
    assert call["generate_audio"] is seedance_request.generate_audio
    assert call["return_last_frame"] is True
    assert result.last_frame_url == "https://model.example/tail.png?signature=private"
    assert "signature=private" not in str(result.metadata)
    assert result.metadata["generation_mode"] == seedance_request.generation_mode
    assert (
        result.metadata["provider_task_id"]
        == f"task-{seedance_request.generation_mode}"
    )
    assert (
        result.metadata["provider_request_id"]
        == f"request-{seedance_request.generation_mode}"
    )
    assert result.metadata["uses_first_frame"] is bool(
        seedance_request.first_frame_url
    )
    assert result.metadata["uses_last_frame"] is bool(
        seedance_request.last_frame_url
    )


def test_seedance_request_allows_optional_text_and_25_audio_only() -> None:
    request = SeedanceVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        generation_mode="multimodal_reference",
        prompt="   ",
        reference_audio_urls=["https://assets.example.com/audio.mp3"],
        duration_seconds=30,
        resolution="720p",
        aspect_ratio="adaptive",
        generate_audio=False,
    )

    assert request.prompt is None
    assert request.generate_audio is False


@pytest.mark.parametrize(
    "payload",
    [
        {
            "model": "doubao-seedance-2-5-260628",
            "generation_mode": "text_to_video",
            "prompt": None,
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "generation_mode": "first_frame",
            "first_frame_url": "https://assets.example.com/first.png",
            "reference_image_urls": ["https://assets.example.com/reference.png"],
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "generation_mode": "first_last_frame",
            "first_frame_url": "https://assets.example.com/first.png",
        },
        {
            "model": "doubao-seedance-2-0-260128",
            "generation_mode": "multimodal_reference",
            "reference_audio_urls": ["https://assets.example.com/audio.mp3"],
        },
        {
            "model": "doubao-seedance-2-5-260628",
            "generation_mode": "multimodal_reference",
            "prompt": "生成",
            "generate_audio": 1,
        },
    ],
)
def test_seedance_request_rejects_invalid_mode_combinations_and_weak_types(
    payload: dict[str, object],
) -> None:
    with pytest.raises(ValueError):
        SeedanceVideoGenerationRequest(
            duration_seconds=4,
            resolution="720p",
            aspect_ratio="16:9",
            **payload,
        )


@pytest.mark.parametrize("task_type", ["edit", "extend"])
def test_seedance_edit_and_extend_normalize_provider_constraints(
    task_type: str,
) -> None:
    request = SeedanceVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        generation_mode="multimodal_reference",
        task_type=task_type,  # type: ignore[arg-type]
        prompt="基于参考视频保持主体一致并调整镜头节奏",
        reference_video_urls=["https://assets.example.com/reference.mp4"],
        duration_seconds=12,
        resolution="720p",
        aspect_ratio="16:9",
        generate_audio=True,
    )
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id=f"task-{task_type}")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/generated.mp4"
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(adapter.generate_seedance_video(request))

    create_call = client.content_generation.tasks.create_calls[0]
    assert request.duration_seconds == -1
    assert request.aspect_ratio == "adaptive"
    assert create_call["duration"] == -1
    assert create_call["ratio"] == "adaptive"
    assert result.metadata["duration_seconds"] == -1
    assert result.metadata["aspect_ratio"] == "adaptive"


def test_seedance_mock_and_real_adapters_return_consistent_metadata() -> None:
    request = SeedanceVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        generation_mode="first_last_frame",
        first_frame_url="https://assets.example.com/first.png",
        last_frame_url="https://assets.example.com/last.png",
        duration_seconds=8,
        resolution="1080p",
        aspect_ratio="adaptive",
        generate_audio=False,
    )
    client = FakeArkClient(
        video_create_responses=[
            SimpleNamespace(id="task-consistency", request_id="request-consistency")
        ],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/generated.mp4"
                ),
            )
        ],
    )

    real = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .generate_seedance_video(request)
    )
    mock = asyncio.run(MockModelArkAdapter(_settings()).generate_seedance_video(request))

    assert set(real.metadata) == set(mock.metadata)
    for key in (
        "model",
        "generation_mode",
        "prompt",
        "duration_seconds",
        "aspect_ratio",
        "resolution",
        "generate_audio",
        "uses_first_frame",
        "uses_last_frame",
        "reference_image_count",
        "reference_video_count",
        "reference_audio_count",
        "status",
    ):
        assert real.metadata[key] == mock.metadata[key]


def test_seedance_adapter_sanitizes_poll_failure() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="seedance-task-failed")],
        video_get_responses=[
            SimpleNamespace(
                status="failed",
                error=SimpleNamespace(
                    code="ProviderFailure",
                    message="secret provider detail; request id: safe-request-1",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = SeedanceVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        generation_mode="text_to_video",
        prompt="产品视频",
        duration_seconds=4,
        resolution="720p",
        aspect_ratio="16:9",
    )

    with pytest.raises(ModelArkProviderError) as exc_info:
        asyncio.run(adapter.generate_seedance_video(request))

    assert str(exc_info.value) == "video generation task failed"
    assert exc_info.value.provider_code == "ProviderFailure"
    assert exc_info.value.request_id == "safe-request-1"
    assert exc_info.value.provider_task_id == "seedance-task-failed"
    assert "secret provider detail" not in exc_info.value.safe_detail()


def test_seedance_adapter_times_out_with_safe_metadata(monkeypatch) -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="seedance-task-timeout")],
        video_get_responses=[SimpleNamespace(status="processing")],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    clock = iter((0.0, 31.0))
    monkeypatch.setattr(modelark_module, "monotonic", lambda: next(clock))
    request = SeedanceVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        generation_mode="text_to_video",
        prompt="产品视频",
        duration_seconds=4,
        resolution="720p",
        aspect_ratio="16:9",
    )

    with pytest.raises(ModelArkProviderError) as exc_info:
        asyncio.run(adapter.generate_seedance_video(request))

    assert exc_info.value.provider_code == "TaskTimeout"
    assert exc_info.value.provider_task_id == "seedance-task-timeout"
    assert exc_info.value.phase == "poll"


def test_byteplus_video_adapter_edits_video_as_reference_candidate() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="video-edit-task-1")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/edited.mp4",
                    last_frame_url=None,
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoEditRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=2,
            description="产品使用过程",
            visual_prompt="自然光",
            duration_seconds=8,
            status=Status.SUCCEEDED,
        ),
        source_video_url="https://assets.example.com/source.mp4",
        prompt="增强产品特写，保持人物动作连续",
        aspect_ratio="16:9",
    )

    result = asyncio.run(adapter.edit_video(request))

    assert result.url == "https://model.example/edited.mp4"
    assert result.metadata["operation"] == "video_edit"
    assert result.metadata["edit_prompt"] == "增强产品特写，保持人物动作连续"
    call = client.content_generation.tasks.create_calls[0]
    assert call["ratio"] == "adaptive"
    assert call["duration"] == -1
    assert call["content"][1] == {
        "type": "video_url",
        "video_url": {"url": "https://assets.example.com/source.mp4"},
        "role": "reference_video",
    }
    assert "保持原视频时长" in call["content"][0]["text"]
    assert "增强产品特写" in call["content"][0]["text"]


def test_byteplus_video_adapter_sanitizes_failed_provider_task() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="video-task-failed")],
        video_get_responses=[
            SimpleNamespace(
                status="failed",
                error=SimpleNamespace(
                    message="provider raw secret response",
                    code="InternalError",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoGenerationRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=1,
            description="产品特写",
            visual_prompt="自然晨光",
            duration_seconds=5,
            status=Status.DRAFT,
        ),
    )

    with pytest.raises(ModelArkProviderError) as exc_info:
        asyncio.run(adapter.generate_video(request))

    error = str(exc_info.value)
    assert error == "video generation task failed"
    assert "provider raw secret response" not in error
    assert exc_info.value.provider_code == "InternalError"
    assert exc_info.value.phase == "poll"
    assert exc_info.value.provider_task_id == "video-task-failed"


def test_byteplus_video_adapter_extracts_safe_provider_request_id() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="video-task-policy")],
        video_get_responses=[
            SimpleNamespace(
                status="failed",
                error=SimpleNamespace(
                    message=(
                        "raw provider text with secret; "
                        "Request id: request-safe-123"
                    ),
                    code="OutputVideoSensitiveContentDetected.PolicyViolation",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoGenerationRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=1,
            description="产品特写",
            visual_prompt="自然晨光",
            duration_seconds=5,
            status=Status.DRAFT,
        ),
    )

    with pytest.raises(ModelArkProviderError) as exc_info:
        asyncio.run(adapter.generate_video(request))

    assert exc_info.value.safe_detail() == (
        "provider_code=OutputVideoSensitiveContentDetected.PolicyViolation; "
        "request_id=request-safe-123; "
        "provider_task_id=video-task-policy; phase=poll"
    )
    assert "raw provider text" not in exc_info.value.safe_detail()
    assert "secret" not in exc_info.value.safe_detail()


def test_byteplus_video_adapter_uses_storyboard_image_as_first_frame() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="video-task-first-frame")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/first-frame.mp4"
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoGenerationRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=2,
            description="产品特写",
            visual_prompt="自然晨光",
            duration_seconds=5,
            status=Status.DRAFT,
        ),
        image_url="https://assets.example.com/storyboard.png",
    )

    result = asyncio.run(adapter.generate_video(request))

    assert result.metadata["uses_first_frame"] is True
    assert result.metadata["aspect_ratio"] == "adaptive"
    assert client.content_generation.tasks.create_calls[0]["ratio"] == "adaptive"
    assert client.content_generation.tasks.create_calls[0]["content"][1] == {
        "type": "image_url",
        "image_url": {"url": "https://assets.example.com/storyboard.png"},
        "role": "first_frame",
    }
    assert len(client.content_generation.tasks.create_calls[0]["content"]) == 2


@pytest.mark.parametrize(
    ("reference_field", "reference_url"),
    [
        ("reference_image_urls", "https://assets.example.com/reference.png"),
        ("reference_video_urls", "https://assets.example.com/reference.mp4"),
        ("reference_audio_urls", "https://assets.example.com/reference.mp3"),
    ],
)
def test_video_generation_request_rejects_first_frame_with_reference_media(
    reference_field: str,
    reference_url: str,
) -> None:
    with pytest.raises(ValueError, match="first frame cannot be combined"):
        VideoGenerationRequest(
            project_id="project-1",
            shot=StoryboardShotCreate(
                project_id="project-1",
                index=2,
                description="产品特写",
                visual_prompt="自然晨光",
                duration_seconds=5,
                status=Status.DRAFT,
            ),
            image_url="https://assets.example.com/first-frame.png",
            **{reference_field: [reference_url]},
        )


def test_byteplus_video_adapter_allows_missing_last_frame() -> None:
    client = FakeArkClient(
        video_create_responses=[SimpleNamespace(id="video-task-no-last-frame")],
        video_get_responses=[
            SimpleNamespace(
                status="succeeded",
                content=SimpleNamespace(
                    video_url="https://model.example/generated.mp4",
                ),
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoGenerationRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=1,
            description="产品特写",
            visual_prompt="自然晨光",
            duration_seconds=5,
            status=Status.DRAFT,
        ),
    )

    result = asyncio.run(adapter.generate_video(request))

    assert result.url == "https://model.example/generated.mp4"
    assert result.last_frame_url is None


def test_hybrid_adapter_routes_video_to_real_adapter() -> None:
    expected = SimpleNamespace(url="https://model.example/generated.mp4")
    real_adapter = SimpleNamespace(generate_video=AsyncMock(return_value=expected))
    mock_adapter = SimpleNamespace(generate_video=AsyncMock())
    adapter = HybridModelArkAdapter(
        character_adapter=real_adapter,
        fallback_adapter=mock_adapter,
    )
    request = VideoGenerationRequest(
        project_id="project-1",
        shot=StoryboardShotCreate(
            project_id="project-1",
            index=1,
            description="产品特写",
            visual_prompt="自然晨光",
            duration_seconds=5,
            status=Status.DRAFT,
        ),
    )

    result = asyncio.run(adapter.generate_video(request))

    assert result is expected
    real_adapter.generate_video.assert_awaited_once_with(request)
    mock_adapter.generate_video.assert_not_awaited()


def test_hybrid_adapter_routes_tool_video_to_real_adapter() -> None:
    expected = SimpleNamespace(url="https://model.example/tool-generated.mp4")
    real_adapter = SimpleNamespace(generate_tool_video=AsyncMock(return_value=expected))
    mock_adapter = SimpleNamespace(generate_tool_video=AsyncMock())
    adapter = HybridModelArkAdapter(
        character_adapter=real_adapter,
        fallback_adapter=mock_adapter,
    )
    request = ToolVideoGenerationRequest(
        model="doubao-seedance-2-5-260628",
        prompt="产品展示",
        duration_seconds=4,
        resolution="720p",
        aspect_ratio="1:1",
    )

    result = asyncio.run(adapter.generate_tool_video(request))

    assert result is expected
    real_adapter.generate_tool_video.assert_awaited_once_with(request)
    mock_adapter.generate_tool_video.assert_not_awaited()


def test_byteplus_character_adapter_rejects_empty_character_output() -> None:
    adapter = BytePlusModelArkAdapter(
        _settings(),
        client=FakeArkClient(chat_responses=[_chat_response('{"characters":[]}')]),
    )

    with pytest.raises(ModelArkTextParseError) as exc_info:
        asyncio.run(adapter.generate_characters(_request()))

    assert "no characters" in str(exc_info.value)


def test_byteplus_character_adapter_sanitizes_provider_errors() -> None:
    adapter = BytePlusModelArkAdapter(
        _settings(),
        client=FakeArkClient(
            chat_responses=[RuntimeError("provider raw secret response")]
        ),
    )

    with pytest.raises(ModelArkProviderError) as exc_info:
        asyncio.run(adapter.generate_characters(_request()))

    error = str(exc_info.value)
    assert "character extraction failed" in error
    assert "provider raw secret response" not in error


def test_byteplus_text_adapter_calls_chat_for_pure_text_story() -> None:
    client = FakeArkClient(
        chat_responses=[
            _chat_response('{"title":"咖啡机故事","content":"故事正文"}'),
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(
        adapter.generate_text(
            TextGenerationRequest(
                project_id="project-1",
                stage=Stage.STORY,
                brief=Brief(
                    prompt="生成一条咖啡机广告",
                    product_name="便携咖啡机",
                ),
            )
        )
    )

    assert result.stage == Stage.STORY
    assert result.title == "咖啡机故事"
    assert result.content == "故事正文"
    assert result.metadata["model"] == "doubao-seed-evolving"
    assert result.metadata["provider"] == "volcengine-modelark"
    assert result.metadata["image_input_count"] == 0
    assert len(client.chat.completions.calls) == 1
    assert client.responses.calls == []
    call = client.chat.completions.calls[0]
    assert call["model"] == "doubao-seed-evolving"
    assert call["response_format"] == {"type": "json_object"}
    assert call["thinking"] == {"type": "disabled"}
    assert "只输出 JSON" in str(call["messages"])


def test_byteplus_text_adapter_calls_responses_for_image_inputs() -> None:
    client = FakeArkClient(
        response_responses=[
            _responses_response('{"title":"图文故事","content":"结合参考图的故事正文"}'),
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(
        adapter.generate_text(
            TextGenerationRequest(
                project_id="project-1",
                stage=Stage.STORY,
                brief=Brief(
                    prompt="生成一条咖啡机广告",
                    product_name="便携咖啡机",
                ),
                image_urls=[
                    "https://assets.example.com/ref-a.png?x=1",
                    "https://assets.example.com/ref-b.png?x=2",
                ],
            )
        )
    )

    assert result.title == "图文故事"
    assert result.metadata["image_input_count"] == 2
    assert client.chat.completions.calls == []
    assert len(client.responses.calls) == 1
    call = client.responses.calls[0]
    assert call["model"] == "doubao-seed-evolving"
    assert call["text"] == {"format": {"type": "json_object"}}
    assert call["thinking"] == {"type": "disabled"}
    content = call["input"][0]["content"]
    assert [item["type"] for item in content] == [
        "input_text",
        "input_image",
        "input_image",
    ]
    assert content[1]["image_url"] == "https://assets.example.com/ref-a.png?x=1"
    assert content[2]["detail"] == "auto"


def test_aigc_llm_uses_responses_only_when_given_an_image() -> None:
    image_url = "https://assets.example.com/image.png?signature=controlled"
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse(
                {
                    "output": [
                        {"content": [{"text": "图片分析结果"}]},
                    ]
                }
            )
        ],
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(
        adapter.generate_aigc_text(
            AigcTextGenerationRequest(
                model="doubao-seed-evolving",
                prompt="分析图片",
                system_prompt="简洁回答",
                image_url=image_url,
            )
        )
    )

    assert result == "图片分析结果"
    assert client.chat.completions.calls == []
    assert len(client.responses.raw_calls) == 1
    call = client.responses.raw_calls[0]
    assert [message["role"] for message in call["input"]] == ["system", "user"]
    content = call["input"][1]["content"]
    assert content == [
        {"type": "input_text", "text": "分析图片"},
        {
            "type": "input_image",
            "image_url": image_url,
            "detail": "auto",
        },
    ]


def test_generated_media_naming_uses_fixed_model_and_ordered_visual_blocks() -> None:
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse(
                {"output": [{"content": [{"text": '{"name":"雨夜霓虹跑车"}'}]}]}
            )
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = AigcGeneratedMediaNamingRequest(
        prompt="雨夜霓虹街道中的红色跑车",
        visual_inputs=[
            {"type": "image", "url": "https://assets.example/first.png"},
            {
                "type": "video",
                "url": "https://assets.example/reference.mp4",
                "fps": 0.3,
            },
            {"type": "image", "url": "https://assets.example/last.png"},
        ],
    )

    result = asyncio.run(adapter.generate_aigc_media_name(request))

    assert result.name == "雨夜霓虹跑车"
    call = client.responses.calls[0]
    assert call["model"] == "doubao-seed-2-0-mini-260428"
    assert call["text"]["format"]["type"] == "json_schema"
    assert call["text"]["format"]["schema"]["additionalProperties"] is False
    content = call["input"][1]["content"]
    assert [item["type"] for item in content] == [
        "input_text",
        "input_image",
        "input_video",
        "input_image",
    ]
    assert content[1]["image_url"].endswith("/first.png")
    assert content[2] == {
        "type": "input_video",
        "video_url": "https://assets.example/reference.mp4",
        "fps": 0.3,
    }
    assert content[3]["image_url"].endswith("/last.png")


@pytest.mark.parametrize(
    "payload",
    [
        '{"name":"一二三四五六七八九十甲"}',
        '{"name":"雨夜跑车","explanation":"候选"}',
        "雨夜跑车",
    ],
)
def test_generated_media_naming_rejects_invalid_provider_response(
    payload: str,
) -> None:
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse({"output": [{"content": [{"text": payload}]}]})
        ]
    )

    with pytest.raises(
        ModelArkTextParseError,
        match="generated media naming response could not be parsed",
    ):
        asyncio.run(
            BytePlusModelArkAdapter(_settings(), client=client)
            .generate_aigc_media_name(
                AigcGeneratedMediaNamingRequest(prompt="雨夜跑车")
            )
        )


def test_mock_generated_media_naming_is_valid_and_deterministic() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = AigcGeneratedMediaNamingRequest(prompt=" 雨夜 霓虹 街道中的跑车 ")

    first = asyncio.run(adapter.generate_aigc_media_name(request))
    second = asyncio.run(adapter.generate_aigc_media_name(request))

    assert first == second
    assert first.name == "创意生成"


def test_byteplus_text_adapter_parses_storyboard_json() -> None:
    raw_response = """
                {
                  "title": "分镜脚本",
                  "content": "分镜正文",
                  "storyboard_shots": [
                    {
                      "project_id": "project-1",
                      "index": 1,
                      "title": "开场",
                      "description": "真实场景痛点",
                      "visual_prompt": "realistic commercial opening",
                      "narration": "旁白",
                      "duration_seconds": 12
                    },
                    {
                      "project_id": "project-1",
                      "index": 2,
                      "title": "收束",
                      "description": "商品 CTA",
                      "visual_prompt": "product call to action",
                      "narration": "立即体验",
                      "duration_seconds": 12
                    }
                  ]
                }
                """
    client = FakeArkClient(
        chat_responses=[
            _chat_response(raw_response),
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(
        adapter.generate_text(
            TextGenerationRequest(
                project_id="project-1",
                stage=Stage.STORYBOARD,
                brief=Brief(
                    prompt="生成一条咖啡机广告",
                    product_name="便携咖啡机",
                    duration_seconds=24,
                ),
                upstream_content="有效剧本正文",
            )
        )
    )

    assert result.stage == Stage.STORYBOARD
    assert result.title == "分镜脚本"
    assert [shot.index for shot in result.storyboard_shots] == [1, 2]
    assert result.storyboard_shots[0].project_id == "project-1"
    assert result.storyboard_shots[1].duration_seconds == 12
    assert result._raw_output == raw_response.strip()
    assert "_raw_output" not in result.model_dump()


@pytest.mark.parametrize("stage", [Stage.STORY, Stage.SCRIPT, Stage.STORYBOARD])
def test_text_response_validation_tls_records_stage_and_safe_schema_summary(
    monkeypatch,
    stage: Stage,
) -> None:
    raw_response = '{"title":"Provider title","storyboard_shots":[]}'
    sink = _capture_tls_events(monkeypatch)
    adapter = BytePlusModelArkAdapter(
        _settings(),
        client=FakeArkClient(chat_responses=[_chat_response(raw_response)]),
    )

    with pytest.raises(ModelArkTextParseError):
        asyncio.run(
            adapter.generate_text(
                TextGenerationRequest(
                    project_id="project-1",
                    stage=stage,
                    brief=Brief(prompt="prompt-must-not-appear"),
                    upstream_content=(
                        "valid upstream"
                        if stage in {Stage.SCRIPT, Stage.STORYBOARD}
                        else None
                    ),
                )
            )
        )

    assert len(sink.events) == 1
    event = sink.events[0]
    assert event["event"] == "aigc.text_generation.response_validation_failed"
    assert event["outcome"] == "failed"
    assert event["stage"] == stage.value
    assert event["phase"] == "response_validation"
    assert event["error_type"] == "ModelArkTextParseError"
    assert event["validation_error_type"] == "ValidationError"
    assert event["output_text"] == raw_response
    assert '"loc":"content"' in event["exception_message"]
    assert '"type":"missing"' in event["exception_message"]
    assert '"input"' not in event["exception_message"]
    assert "prompt-must-not-appear" not in json.dumps(event)


def test_stream_text_response_validation_tls_records_json_location(
    monkeypatch,
) -> None:
    raw_response = '{"title":"Script","content":"broken"'
    sink = _capture_tls_events(monkeypatch)
    adapter = BytePlusModelArkAdapter(
        _settings(),
        client=FakeArkClient(),
        async_client=_fake_async_client([raw_response]),
    )

    async def consume() -> None:
        async for _ in adapter.stream_text(
            TextGenerationRequest(
                project_id="project-1",
                stage=Stage.SCRIPT,
                brief=Brief(prompt="script prompt"),
                upstream_content="story",
            )
        ):
            pass

    with pytest.raises(ModelArkTextParseError):
        asyncio.run(consume())

    assert len(sink.events) == 1
    event = sink.events[0]
    assert event["stage"] == Stage.SCRIPT.value
    assert event["validation_error_type"] == "JSONDecodeError"
    assert "line=1" in event["exception_message"]
    assert "column=" in event["exception_message"]
    assert event["output_text"] == raw_response


def test_byteplus_text_adapter_sanitizes_provider_and_parse_errors() -> None:
    provider_adapter = BytePlusModelArkAdapter(
        _settings(),
        client=FakeArkClient(
            chat_responses=[
                RuntimeError("provider failed with sk-test-secret and signed-url"),
            ]
        ),
    )

    with pytest.raises(ModelArkProviderError) as provider_exc:
        asyncio.run(
            provider_adapter.generate_text(
                TextGenerationRequest(
                    project_id="project-1",
                    stage=Stage.STORY,
                    brief=Brief(prompt="生成一条咖啡机广告"),
                )
            )
        )

    provider_error = str(provider_exc.value)
    assert "story" in provider_error
    assert "sk-test-secret" not in provider_error
    assert "signed-url" not in provider_error

    parse_adapter = BytePlusModelArkAdapter(
        _settings(),
        client=FakeArkClient(chat_responses=[_chat_response("not json")]),
    )

    with pytest.raises(ModelArkTextParseError) as parse_exc:
        asyncio.run(
            parse_adapter.generate_text(
                TextGenerationRequest(
                    project_id="project-1",
                    stage=Stage.STORY,
                    brief=Brief(prompt="生成一条咖啡机广告"),
                )
            )
        )

    parse_error = str(parse_exc.value)
    assert "valid JSON" in parse_error
    assert "not json" not in parse_error


def test_byteplus_video_prompt_optimizer_uses_structured_json_contract() -> None:
    shot = StoryboardShotCreate(
        project_id="project-1",
        index=1,
        title="通勤开场",
        description="林然在地铁站拿出便携咖啡机。",
        visual_prompt="自然晨光，中景跟拍。",
        narration="旁白：随时喝到新鲜咖啡。",
        duration_seconds=5,
    )
    baseline = build_single_shot_video_prompt(shot)
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                "```json\n"
                + '{"optimized_prompt":'
                + json.dumps(baseline, ensure_ascii=False)
                + "}\n```"
            )
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)
    request = VideoPromptOptimizationRequest(
        project_id="project-1",
        brief=Brief(
            prompt="生成便携咖啡机广告",
            product_name="便携咖啡机",
            aspect_ratio="9:16",
        ),
        shot=VideoPromptOptimizationShotContext(
            title=shot.title,
            description=shot.description,
            visual_prompt=shot.visual_prompt,
            narration=shot.narration,
            duration_seconds=5,
            timeline_start_seconds=0,
            timeline_end_seconds=5,
        ),
        atomic_shots=[
            VideoPromptOptimizationShotContext(
                title=shot.title,
                description=shot.description,
                visual_prompt=shot.visual_prompt,
                narration=shot.narration,
                duration_seconds=5,
                timeline_start_seconds=0,
                timeline_end_seconds=5,
            )
        ],
        video_prompt="当前编辑草稿",
        baseline_prompt=baseline,
        reference_asset_labels=["(参考@图1)"],
    )

    result = asyncio.run(adapter.optimize_video_prompt(request))

    assert result.optimized_prompt == baseline
    call = client.chat.completions.calls[0]
    assert call["response_format"] == {"type": "json_object"}
    assert call["temperature"] == 0.1
    assert call["thinking"] == {"type": "disabled"}
    assert [message["role"] for message in call["messages"]] == ["system", "user"]
    messages = str(call["messages"])
    assert "optimized_prompt" in messages
    assert "当前编辑草稿" in messages
    assert "(参考@图1)" in messages
    assert "半角括号和 @" in messages
    assert "不得改回旧式引用" in messages
    assert "不得猜测素材内容或新增编号" in messages


def test_mock_video_prompt_optimizer_is_deterministic_and_structured() -> None:
    shot = StoryboardShotCreate(
        project_id="project-1",
        index=1,
        description="商品进入画面。",
        visual_prompt="稳定推近。",
        duration_seconds=4,
    )
    baseline = build_single_shot_video_prompt(shot)
    context = VideoPromptOptimizationShotContext(
        description=shot.description,
        visual_prompt=shot.visual_prompt,
        duration_seconds=4,
        timeline_start_seconds=0,
        timeline_end_seconds=4,
    )
    request = VideoPromptOptimizationRequest(
        project_id="project-1",
        brief=Brief(prompt="商品广告"),
        shot=context,
        atomic_shots=[context],
        video_prompt=baseline,
        baseline_prompt=baseline,
    )
    adapter = MockModelArkAdapter(_settings())

    first = asyncio.run(adapter.optimize_video_prompt(request))
    second = asyncio.run(adapter.optimize_video_prompt(request))

    assert first == second
    assert "优化增强" in first.optimized_prompt
    assert "[0s-4s]" in first.optimized_prompt
    assert first.optimized_prompt.count("【连续时间轴】") == 1


def test_aigc_image_prompt_optimizer_uses_structured_seedream_contract() -> None:
    request = AigcImagePromptOptimizationRequest(
        text="把包装改成红色",
        reference_instructions=["保留商标位置"],
        generation_modes=["image_to_image"],
        reference_image_count=2,
    )
    system_prompt, user_prompt = (
        MockModelArkAdapter.build_aigc_image_prompt_optimization_messages(request)
    )
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                json.dumps(
                    {
                        "optimized_text": "将产品包装改为红色，其余内容保持不变",
                        "optimized_reference_instructions": ["保持商标位置与大小不变"],
                    },
                    ensure_ascii=False,
                )
            )
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .optimize_aigc_image_prompt(request)
    )

    assert result.optimized_text.startswith("将产品包装")
    assert result.optimized_reference_instructions == ["保持商标位置与大小不变"]
    assert "不得生成 <bbox>" in system_prompt
    assert "reference_image_count" in user_prompt
    call = client.chat.completions.calls[0]
    assert call["response_format"] == {"type": "json_object"}
    assert call["temperature"] == 0.1


def test_aigc_prompt_optimizer_uses_responses_without_thinking() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="llm-1",
        target_type="llm",
        target_config={
            "model": "doubao-seed-evolving",
            "system_prompt": "你是广告分析师",
        },
        optimization_direction="提升结构清晰度",
        text="分析投放素材",
    )
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse(
                {
                    "output": [
                        {
                            "content": [
                                {
                                    "text": json.dumps(
                                        {
                                            "optimized_text": (
                                                "请分析投放素材并输出结构化结论。"
                                            ),
                                            "optimized_reference_instructions": [],
                                        },
                                        ensure_ascii=False,
                                    )
                                }
                            ]
                        }
                    ]
                }
            )
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .optimize_aigc_prompt(request)
    )

    assert result.optimized_text == "请分析投放素材并输出结构化结论。"
    assert client.chat.completions.calls == []
    assert len(client.responses.calls) == 1
    call = client.responses.calls[0]
    assert call["model"] == "doubao-seed-evolving"
    assert call["text"] == {"format": {"type": "json_object"}}
    assert call["thinking"] == {"type": "disabled"}
    assert call["max_output_tokens"] == 4096
    assert call["timeout"] == 120
    assert [item["role"] for item in call["input"]] == ["system", "user"]
    assert all(
        item["content"][0]["type"] == "input_text"
        for item in call["input"]
    )


def test_seedream_prompt_resource_matches_product_specification() -> None:
    source = (
        Path(__file__).parents[2]
        / "docs"
        / "Seedream生图提示词生成规范.md"
    ).read_text(encoding="utf-8")

    assert load_seedream_image_prompt() == source


@pytest.mark.parametrize(
    ("generation_type", "prefix"),
    [
        ("文生图", ""),
        ("图像编辑", "```text\n"),
        ("参考图生图", "```markdown\n"),
    ],
)
def test_parse_seedream_prompt_payload_accepts_supported_formats(
    generation_type: str,
    prefix: str,
) -> None:
    suffix = "\n```" if prefix else ""
    result = BytePlusModelArkAdapter._parse_seedream_prompt_payload(
        (
            f"{prefix}【生图类型】：{generation_type}\n"
            "【优化后提示词】\n"
            "第一行画面描述。\n第二行画面描述。\n"
            "【优化说明】: 明确了主体和环境。"
            f"{suffix}"
        )
    )

    assert isinstance(result, AigcSeedreamPromptOptimizationResult)
    assert result.generation_type == generation_type
    assert result.optimized_text == "第一行画面描述。\n第二行画面描述。"
    assert result.optimization_explanation == "明确了主体和环境。"


def test_parse_seedream_prompt_payload_accepts_json_contract() -> None:
    result = BytePlusModelArkAdapter._parse_seedream_prompt_payload(
        json.dumps(
            {
                "generation_type": "文生图",
                "optimized_text": "设计一张红色商品海报，使用竖版构图。",
                "optimization_explanation": "补充了主体层级和构图。"
            },
            ensure_ascii=False,
        )
    )

    assert result.generation_type == "文生图"
    assert result.optimized_text == "设计一张红色商品海报，使用竖版构图。"
    assert result.optimization_explanation == "补充了主体层级和构图。"


@pytest.mark.parametrize(
    "payload",
    [
        "",
        "【生图类型】文生图\n【优化后提示词】画一只猫。",
        (
            "【优化后提示词】画一只猫。\n"
            "【生图类型】文生图\n"
            "【优化说明】补充细节。"
        ),
        (
            "【生图类型】未知\n"
            "【优化后提示词】画一只猫。\n"
            "【优化说明】补充细节。"
        ),
        (
            "【生图类型】文生图\n"
            "【优化后提示词】\n"
            "【优化说明】补充细节。"
        ),
        (
            "【生图类型】文生图\n"
            "【优化后提示词】画一只猫。\n"
            "【优化说明】补充细节。\n"
            "【额外内容】不允许"
        ),
    ],
)
def test_parse_seedream_prompt_payload_rejects_malformed_output(
    payload: str,
) -> None:
    with pytest.raises(
        ModelArkTextParseError,
        match="Seedream prompt optimization response could not be parsed",
    ):
        BytePlusModelArkAdapter._parse_seedream_prompt_payload(payload)


def test_aigc_prompt_optimizer_uses_seedream_json_protocol() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="text_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "aspect_ratio": "9:16",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="红色商品海报",
    )
    output = json.dumps(
        {
            "generation_type": "文生图",
            "optimized_text": "设计一张红色商品海报，主体清晰，使用竖版构图。",
            "optimization_explanation": "补充了主体层级和构图。"
        },
        ensure_ascii=False,
    )
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse({"output": [{"content": [{"text": output}]}]})
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .optimize_aigc_prompt(request)
    )

    assert isinstance(result, AigcSeedreamPromptOptimizationResult)
    assert result.generation_type == "文生图"
    call = client.responses.calls[0]
    assert call["text"] == {"format": {"type": "json_object"}}
    assert call["input"][0]["content"][0]["text"] == load_seedream_image_prompt()
    assert "canonical_anchors" not in call["input"][1]["content"][0]["text"]


def _image_mode_prompt_request(
    target_type: str,
    generation_mode: str | None,
    reference_image_count: int = 2,
) -> AigcPromptOptimizeRequest:
    return AigcPromptOptimizeRequest(
        target_node_id="unified-image",
        target_type=target_type,
        target_config={
            "model": (
                "doubao-seedream-5-5-261028"
                if generation_mode == "rgba"
                else "doubao-seedream-5-0-pro-260628"
            ),
            **({"operation": target_type} if target_type == "image_to_image" else {}),
            **({"generation_mode": generation_mode} if generation_mode else {}),
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": (
                reference_image_count if target_type == "image_to_image" else 0
            ),
        },
        text="  生成红色产品主图  ",
        optimization_direction="保留品牌与构图",
        reference_instructions=(
            ["  保留参考图1的主体  ", "参考图2<bbox>10 20 30 40</bbox>"][:reference_image_count]
            if target_type == "image_to_image"
            else []
        ),
    )


@pytest.mark.parametrize("target_type", ["text_to_image", "image_to_image"])
@pytest.mark.parametrize("generation_mode", [None, "basic", "rgba"])
def test_real_prompt_optimizer_captures_image_mode_context_without_generation(
    target_type: str,
    generation_mode: str | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    request = _image_mode_prompt_request(target_type, generation_mode)
    before = request.model_dump(mode="json")
    helper = Mock(
        wraps=prompt_optimization_module.build_image_prompt_optimization_context
    )
    monkeypatch.setattr(
        prompt_optimization_module, "build_image_prompt_optimization_context", helper
    )
    output = {
        "generation_type": "文生图" if target_type == "text_to_image" else "参考图生图",
        "optimized_text": "生成清晰的红色产品主图。",
        "optimization_explanation": "明确了主体。",
    }
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse(
                {"output": [{"content": [{"text": json.dumps(output, ensure_ascii=False)}]}]}
            )
        ]
    )
    source_url = (
        "https://assets.example.com/ordinary-reference.jpg?signature=secret"
        if target_type == "image_to_image"
        else None
    )

    result = asyncio.run(
        ModelArkGenerationService(
            adapter=BytePlusModelArkAdapter(_settings(), client=client)
        ).optimize_aigc_prompt(request, source_image_url=source_url)
    )

    helper.assert_called_once_with(request, has_source_image=source_url is not None)
    assert len(client.responses.raw_calls) == 1
    call = client.responses.raw_calls[0]
    assert call["model"] == _settings().ark_text_model
    assert call["text"] == {"format": {"type": "json_object"}}
    assert call["input"][0]["content"][0]["text"] == load_seedream_image_prompt()
    user_content = call["input"][1]["content"]
    context = json.loads(user_content[0]["text"].split("\n", 1)[1])
    assert context["target_config"] == before["target_config"]
    assert context["current_text"] == before["text"]
    assert context["reference_instructions"] == before["reference_instructions"]
    assert context["optimization_direction"] == before["optimization_direction"]
    assert context["has_source_image"] == (source_url is not None)
    if generation_mode == "rgba":
        goal = context["image_generation_goal"]
        assert goal["operation"] == target_type
        assert goal["background"] == "transparent"
        assert goal["output_format"] == "png"
        assert "RGBA 透明背景" in user_content[0]["text"]
        if target_type == "image_to_image":
            assert "普通参考图无需透明通道" in goal["guidance"]
    else:
        assert "image_generation_goal" not in context
    if source_url:
        assert [item["type"] for item in user_content] == ["input_text", "input_image"]
        assert user_content[1]["image_url"] == source_url
        assert source_url not in user_content[0]["text"]
    else:
        assert [item["type"] for item in user_content] == ["input_text"]
    assert result.optimized_text == output["optimized_text"]
    assert result.optimized_reference_instructions == before["reference_instructions"]
    assert request.model_dump(mode="json") == before
    assert client.images.calls == []
    assert client.chat.completions.calls == []


@pytest.mark.parametrize("target_type", ["text_to_image", "image_to_image"])
@pytest.mark.parametrize("generation_mode", [None, "basic", "rgba"])
@pytest.mark.parametrize("reference_image_count", [1, 2])
def test_mock_prompt_optimizer_consumes_same_image_mode_context(
    target_type: str,
    generation_mode: str | None,
    reference_image_count: int,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    request = _image_mode_prompt_request(
        target_type, generation_mode, reference_image_count
    )
    before = request.model_dump(mode="json")
    helper = Mock(
        wraps=prompt_optimization_module.build_image_prompt_optimization_context
    )
    monkeypatch.setattr(
        prompt_optimization_module, "build_image_prompt_optimization_context", helper
    )
    source_url = "https://example.com/reference.jpg" if target_type == "image_to_image" else None
    adapter = MockModelArkAdapter(_settings())
    generate_image = AsyncMock(side_effect=AssertionError("must not generate images"))
    monkeypatch.setattr(adapter, "generate_project_image", generate_image)

    result = asyncio.run(
        ModelArkGenerationService(adapter=adapter).optimize_aigc_prompt(
            request, source_image_url=source_url
        )
    )

    helper.assert_called_once_with(request, has_source_image=source_url is not None)
    if generation_mode == "rgba":
        assert "RGBA 透明背景 PNG" in result.optimized_text
        assert result.generation_type == (
            "文生图" if target_type == "text_to_image" else "参考图生图"
        )
    else:
        assert "RGBA" not in result.optimized_text
    assert request.text.strip() in result.optimized_text
    assert result.optimized_reference_instructions == before["reference_instructions"]
    assert request.model_dump(mode="json") == before
    generate_image.assert_not_awaited()


def test_aigc_prompt_optimizer_accepts_multi_reference_generation_type() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_to_image",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 3,
        },
        text="参考三张服装图片生成男模特上身图",
    )
    output = (
        "【生图类型】参考图生图\n"
        "【优化后提示词】\n"
        "参考三张服装图片的版型与细节，生成男模特上身图。\n"
        "【优化说明】\n"
        "明确了多张参考图的用途。"
    )
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse({"output": [{"content": [{"text": output}]}]})
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .optimize_aigc_prompt(request)
    )

    assert result.generation_type == "参考图生图"


def test_aigc_prompt_optimizer_rejects_legacy_image_response() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_to_image",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 4,
        },
        text="生成家庭场景",
    )
    client = FakeArkClient(
        response_responses=[
            FakeRawResponse(
                {
                    "output": [
                        {
                            "content": [
                                {
                                    "text": json.dumps(
                                        {
                                            "optimized_text": "生成清晰的家庭场景",
                                            "optim_reference_instructions": [
                                                "参考图1"
                                            ],
                                        },
                                        ensure_ascii=False,
                                    )
                                }
                            ]
                        }
                    ]
                }
            )
        ]
    )

    with pytest.raises(
        ModelArkTextParseError,
        match="AIGC Seedream prompt optimization response has an invalid JSON structure",
    ):
        asyncio.run(
            BytePlusModelArkAdapter(_settings(), client=client)
            .optimize_aigc_prompt(request)
        )


def test_aigc_prompt_optimizer_parses_image_tagged_contract() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="text_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "aspect_ratio": "9:16",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="红色商品海报",
    )
    payload = (
        "【生图类型】文生图\n"
        "【优化后提示词】\n"
        "设计红色商品海报，使用清晰的竖版视觉层级和摄影棚光线。\n"
        "【优化说明】\n"
        "补充了构图和光影。"
    )
    client = FakeArkClient(
        response_responses=[
                FakeRawResponse({"output": [{"content": [{"text": payload}]}]})
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .optimize_aigc_prompt(request)
    )

    assert result.generation_type == "文生图"
    assert result.optimization_explanation == "补充了构图和光影。"


def test_aigc_prompt_optimizer_sends_one_image_outside_json_context() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_edit",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="把人物外套改成蓝色，其他内容保持不变",
    )
    payload = (
        "【生图类型】图像编辑\n"
        "【优化后提示词】\n"
        "把图中人物外套改成蓝色，保持其他内容不变。\n"
        "【优化说明】\n"
        "明确了编辑对象和保持范围。"
    )
    source_url = "https://assets.example.com/source.png?signature=secret"
    client = FakeArkClient(
        response_responses=[
                FakeRawResponse({"output": [{"content": [{"text": payload}]}]})
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client).optimize_aigc_prompt(
            request,
            source_image_url=source_url,
        )
    )

    assert isinstance(result, AigcSeedreamPromptOptimizationResult)
    assert result.generation_type == "图像编辑"
    call = client.responses.calls[0]
    user_content = call["input"][1]["content"]
    assert [item["type"] for item in user_content] == [
        "input_text",
        "input_image",
    ]
    assert user_content[1]["image_url"] == source_url
    assert source_url not in user_content[0]["text"]


def test_aigc_prompt_optimizer_defers_incompatible_type_normalization_to_service() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_edit",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="删除角落的小物件，其他内容保持不变",
    )
    local = (
        "【生图类型】图像编辑\n"
        "【优化后提示词】\n"
        "删除角落的小物件，其他内容保持不变。\n"
        "【优化说明】\n"
        "明确了编辑对象。"
    )
    client = FakeArkClient(
        response_responses=[
                FakeRawResponse({"output": [{"content": [{"text": local}]}]})
        ]
    )

    result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client)
        .optimize_aigc_prompt(request)
    )
    assert result.generation_type == "图像编辑"
    with pytest.raises(ModelArkTextParseError, match="invalid structure"):
        BytePlusModelArkAdapter._parse_aigc_prompt_sections_payload(
            json.dumps(
                {
                    "optimization_mode": "local_edit",
                    "optimized_text": "Edit only the requested object.",
                    "optimized_reference_instructions": [],
                    "sections": [
                        {"label": "Subject", "content": "Invalid mixed result."}
                    ],
                }
            )
        )


def test_image_edit_local_mode_uses_edit_source_not_reference_count() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_edit",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="把外套改成蓝色，其他内容保持不变",
    )

    assert aigc_local_edit_mode_allowed(request, has_source_image=True)
    assert not aigc_local_edit_mode_allowed(request, has_source_image=False)
    assert not aigc_local_edit_mode_allowed(
        request.model_copy(
            update={
                "target_config": request.target_config.model_copy(
                    update={"reference_image_count": 1}
                )
            }
        ),
        has_source_image=True,
    )


def test_aigc_prompt_optimizer_normalizes_image_section_order() -> None:
    payload = {
        "optimization_mode": "full_design",
        "sections": [
            {
                "label": "Reference Usage",
                "content": "Use the reference image to preserve product identity.",
            },
            {
                "label": "Subject & Action",
                "content": "Show the floor washer lying completely flat at 180 degrees.",
            },
            {
                "label": "Composition",
                "content": "Use a 1:1 square frame with a low near-floor camera angle.",
            },
            {
                "label": "Lighting & Realism",
                "content": "Use realistic indoor lighting and crisp product details.",
            },
            {
                "label": "Negative Prompt",
                "content": "Avoid upright washer positioning and unrelated appliances.",
            },
        ],
        "optimized_reference_instructions": [],
    }

    result = BytePlusModelArkAdapter._parse_aigc_prompt_sections_payload(
        json.dumps(payload)
    )

    assert [section.label for section in result.sections] == [
        "Reference Usage",
        "Subject & Action",
        "Lighting & Realism",
        "Composition",
        "Negative Prompt",
    ]


def test_aigc_prompt_optimizer_normalizes_labels_and_accepts_missing_composition() -> None:
    payload = {
        "optimization_mode": "full_design",
        "sections": [
            {
                "label": "  Subject: ",
                "content": "Show the requested product.",
            },
            {
                "label": "Negative Prompt",
                "content": "Avoid blur.",
            },
            {
                "label": "Lighting",
                "content": "Use soft light.",
            },
        ],
        "optimized_reference_instructions": [],
    }

    result = BytePlusModelArkAdapter._parse_aigc_prompt_sections_payload(
        json.dumps(payload)
    )

    assert [section.label for section in result.sections] == [
        "Subject",
        "Lighting",
        "Negative Prompt",
    ]


def test_aigc_prompt_optimizer_rejects_provider_authored_constraint_evidence() -> None:
    payload = {
        "optimization_mode": "full_design",
        "sections": [
            {"label": "Product", "content": "Show the requested product."},
            {"label": "Lighting", "content": "Use clean studio lighting."},
            {"label": "Composition", "content": "Use balanced framing."},
            {"label": "Negative Prompt", "content": "No unrelated objects."},
        ],
        "optimized_reference_instructions": [],
        "source_constraint_evidence": [
            {
                "kind": "exclusion",
                "source_text": "不要出现水滴",
                "output_text": "no unrelated objects",
            }
        ],
    }

    with pytest.raises(ModelArkTextParseError, match="invalid structure"):
        BytePlusModelArkAdapter._parse_aigc_prompt_sections_payload(
            json.dumps(payload)
        )


@pytest.mark.parametrize(
    "text",
    [
        "室内客厅中的产品、人物和猫",
        "红色商品主图",
        "简洁纯背景",
    ],
)
def test_mock_image_prompt_uses_deterministic_seedream_contract(
    text: str,
) -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="text_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "aspect_ratio": "9:16",
            "size": "2K",
            "reference_image_count": 0,
        },
        text=text,
    )
    adapter = MockModelArkAdapter(_settings())

    first = asyncio.run(adapter.optimize_aigc_prompt(request))
    second = asyncio.run(adapter.optimize_aigc_prompt(request))

    assert first == second
    assert first.generation_type == "文生图"
    assert text in first.optimized_text
    assert first.optimization_explanation


@pytest.mark.parametrize(
    "text",
    [
        "商品“不要出现多余人物”",
        "室内有人",
        "不要动物",
        "禁止商品",
        "无人物",
        "no animals",
        "without people",
        "without products",
    ],
)
def test_mock_image_prompt_preserves_positive_and_negative_source_text(
    text: str,
) -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="text_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "aspect_ratio": "9:16",
            "size": "2K",
            "reference_image_count": 0,
        },
        text=text,
    )

    result = asyncio.run(
        MockModelArkAdapter(_settings()).optimize_aigc_prompt(request)
    )

    assert result.generation_type == "文生图"
    assert text in result.optimized_text


def test_mock_image_edit_classifies_reference_generation() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_edit",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 2,
        },
        text="只替换背景，保留红色产品",
        reference_instructions=["缩小人物", "保持蓝色外套"],
    )

    result = asyncio.run(
        MockModelArkAdapter(_settings()).optimize_aigc_prompt(
            request,
            source_image_url="https://example.com/source.png",
        )
    )

    assert result.generation_type == "参考图生图"
    assert "参考输入图片" in result.optimized_text
    system_prompt, _ = MockModelArkAdapter.build_aigc_prompt_optimization_messages(
        request
    )
    assert system_prompt == load_seedream_image_prompt()


def test_real_and_mock_image_prompts_do_not_emit_canonical_anchors() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="text_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "aspect_ratio": "9:16",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="青岚气泡水产品主图，展示 2 瓶产品，不要出现水滴",
    )
    system_prompt, user_prompt = (
        MockModelArkAdapter.build_aigc_prompt_optimization_messages(request)
    )
    mock_result = asyncio.run(
        MockModelArkAdapter(_settings()).optimize_aigc_prompt(request)
    )
    assert system_prompt == load_seedream_image_prompt()
    assert "canonical_anchors" not in user_prompt
    assert "青岚气泡水" in mock_result.optimized_text
    assert "2 瓶产品" in mock_result.optimized_text
    assert "不要出现水滴" in mock_result.optimized_text


def test_mock_image_edit_passes_service_background_constraint_validation() -> None:
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_edit",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 0,
        },
        text="只替换背景，保留红色产品，品牌: ACME，型号: ZX-9。",
    )

    result = asyncio.run(
        ModelArkGenerationService(adapter=MockModelArkAdapter(_settings()))
        .optimize_aigc_prompt(
            request,
            source_image_url="https://example.com/source.png",
        )
    )

    assert result.generation_type == "图像编辑"
    assert "仅执行上述编辑" in result.optimized_text
    assert "ACME" in result.optimized_text
    assert "ZX-9" in result.optimized_text


def test_mock_image_prompt_preserves_bbox_token_and_coordinates() -> None:
    bbox_token = "Image 1 <bbox> 100 200 700 800 </bbox>"
    request = AigcPromptOptimizeRequest(
        target_node_id="image-model",
        target_type="image_to_image",
        target_config={
            "model": "doubao-seedream-5-0-pro-260628",
            "operation": "image_to_image",
            "aspect_ratio": "1:1",
            "size": "2K",
            "reference_image_count": 1,
        },
        text="保留红色产品并调整框选人物。",
        reference_instructions=[
            f"缩小框选人物，保持蓝色外套，保留 {bbox_token}。"
        ],
    )

    result = asyncio.run(
        ModelArkGenerationService(adapter=MockModelArkAdapter(_settings()))
        .optimize_aigc_prompt(request)
    )

    assert bbox_token in result.optimized_reference_instructions[0]


def test_aigc_image_prompt_service_rejects_changed_reference_count() -> None:
    adapter = SimpleNamespace(
        optimize_aigc_image_prompt=AsyncMock(
            return_value=AigcImagePromptOptimizationResult(
                optimized_text="优化结果",
                optimized_reference_instructions=[],
            )
        )
    )
    service = ModelArkGenerationService(adapter=adapter)

    with pytest.raises(ModelArkTextParseError, match="changed reference count"):
        asyncio.run(
            service.optimize_aigc_image_prompt(
                text="修改包装",
                reference_instructions=["保留商标"],
                generation_modes=["image_to_image"],
                reference_image_count=1,
            )
        )


def test_english_video_prompt_optimizer_messages_and_mock_follow_brief_language() -> None:
    shot = StoryboardShotCreate(
        project_id="project-1",
        index=1,
        description="A commuter reveals the compact coffee maker.",
        visual_prompt="Medium tracking shot in natural morning light.",
        narration="Narration: Fresh coffee wherever you go.",
        duration_seconds=5,
    )
    brief = Brief(
        prompt="Create a compact coffee maker ad.",
        target_language=TargetLanguage.EN,
    )
    baseline = build_single_shot_video_prompt(
        shot,
        target_language=TargetLanguage.EN,
    )
    context = VideoPromptOptimizationShotContext(
        description=shot.description,
        visual_prompt=shot.visual_prompt,
        narration=shot.narration,
        duration_seconds=5,
        timeline_start_seconds=0,
        timeline_end_seconds=5,
    )
    request = VideoPromptOptimizationRequest(
        project_id="project-1",
        brief=brief,
        shot=context,
        atomic_shots=[context],
        video_prompt=baseline,
        baseline_prompt=baseline,
        reference_asset_labels=["(参考@图1)"],
    )

    system_prompt, user_prompt = (
        MockModelArkAdapter.build_video_prompt_optimization_messages(request)
    )
    optimized = asyncio.run(MockModelArkAdapter(_settings()).optimize_video_prompt(request))
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                json.dumps(
                    {"optimized_prompt": baseline},
                    ensure_ascii=False,
                )
            )
        ]
    )
    real_result = asyncio.run(
        BytePlusModelArkAdapter(_settings(), client=client).optimize_video_prompt(
            request
        )
    )

    assert "[Overall Requirements]" in system_prompt
    assert "natural, clear English speech" in system_prompt
    assert "Do not include subtitles" in system_prompt
    assert "authoritative backend context" in user_prompt
    assert "请根据" not in user_prompt
    assert "Optimization enhancement:" in optimized.optimized_prompt
    assert optimized.optimized_prompt.count("[Continuous Timeline]") == 1
    assert "【连续时间轴】" not in optimized.optimized_prompt
    assert real_result.optimized_prompt == baseline
    real_messages = str(client.chat.completions.calls[0]["messages"])
    assert "[Overall Requirements]" in real_messages
    assert "natural, clear English speech" in real_messages
    assert "请根据" not in real_messages


def test_script_prompt_includes_story_and_brief_constraints() -> None:
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.SCRIPT,
        brief=Brief(
            prompt="生成一条咖啡机广告",
            target_platform="douyin",
            aspect_ratio="9:16",
            duration_seconds=24,
            style="真实晨光",
            audience="通勤白领",
            product_name="便携咖啡机",
            summary="主打清晨通勤场景",
            selling_points=["30秒出杯", "轻量便携"],
        ),
        upstream_content="主角赶地铁前需要一杯稳定好喝的咖啡。",
    )

    prompt = MockModelArkAdapter.build_script_prompt(request)

    for expected in [
        "主角赶地铁前需要一杯稳定好喝的咖啡",
        "便携咖啡机",
        "douyin",
        "9:16",
        "24s",
        "真实晨光",
        "通勤白领",
        "30秒出杯、轻量便携",
        "画面描述、人物动作、台词/旁白、商品露出、节奏说明、转化号召",
    ]:
        assert expected in prompt


def test_english_script_prompt_and_real_adapter_request_enforce_english_output() -> None:
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.SCRIPT,
        brief=Brief(
            prompt="Create a conversion ad for BluePeak X1",
            target_language=TargetLanguage.EN,
            target_platform="TikTok",
            aspect_ratio="9:16",
            duration_seconds=24,
            style="natural morning light",
            audience="urban commuters",
            product_name="BluePeak X1",
            selling_points=["30-second brew", "travel ready"],
        ),
        upstream_content="Avery Chen needs reliable coffee before the train.",
    )
    client = FakeArkClient(
        chat_responses=[
            _chat_response(
                '{"title":"BluePeak X1 Ad Script",'
                '"content":"Scene 1: Avery Chen introduces BluePeak X1."}'
            )
        ]
    )
    adapter = BytePlusModelArkAdapter(_settings(), client=client)

    result = asyncio.run(adapter.generate_text(request))
    prompt = client.chat.completions.calls[0]["messages"][0]["content"]

    assert result.title == "BluePeak X1 Ad Script"
    for expected in [
        "Write the title and complete content in English",
        "Avery Chen",
        "BluePeak X1",
        "Visual Description",
        "Character Action",
        "Dialogue / Voice-over",
        "Product Placement",
        "Pacing",
        "Call to Action",
    ]:
        assert expected in prompt
    assert "使用中文" not in prompt
    assert "中文标题" not in prompt


def test_mock_english_script_output_is_fully_english_and_keeps_proper_names() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.SCRIPT,
        brief=Brief(
            prompt="Create a conversion ad for BluePeak X1",
            target_language=TargetLanguage.EN,
            target_platform="TikTok",
            aspect_ratio="9:16",
            duration_seconds=24,
            style="natural morning light",
            audience="urban commuters",
            product_name="BluePeak X1",
            selling_points=["30-second brew", "travel ready"],
        ),
        upstream_content="Avery Chen needs reliable coffee before the train.",
    )

    result = asyncio.run(adapter.generate_text(request))

    assert result.title == "BluePeak X1 24-Second Ad Script"
    assert "Avery Chen needs reliable coffee" in result.content
    for expected in [
        "## Scene 1",
        "Visual Description",
        "Character Action",
        "Dialogue / Voice-over",
        "Product Placement",
        "Pacing",
        "Call to Action",
        "BluePeak X1",
    ]:
        assert expected in result.content
    assert not re.search(r"[\u4e00-\u9fff]", result.title + result.content)


def test_mock_script_output_reflects_story_and_required_structure() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.SCRIPT,
        brief=Brief(
            prompt="生成一条咖啡机广告",
            target_platform="douyin",
            aspect_ratio="9:16",
            duration_seconds=24,
            style="真实晨光",
            audience="通勤白领",
            product_name="便携咖啡机",
            selling_points=["30秒出杯", "轻量便携"],
        ),
        upstream_content="主角赶地铁前需要一杯稳定好喝的咖啡。",
    )

    result = asyncio.run(adapter.generate_text(request))

    assert result.stage == Stage.SCRIPT
    assert result.title == "便携咖啡机 24秒广告剧本"
    for expected in [
        "主角赶地铁前需要一杯稳定好喝的咖啡",
        "商品：便携咖啡机",
        "平台：douyin",
        "比例：9:16",
        "时长：24s",
        "风格：真实晨光",
        "受众：通勤白领",
        "卖点：30秒出杯、轻量便携",
        "## 场次 1",
        "画面描述",
        "人物动作",
        "台词/旁白",
        "商品露出",
        "节奏说明",
        "转化号召",
    ]:
        assert expected in result.content
    assert result.metadata["has_upstream"] is True


def test_storyboard_prompt_includes_script_and_brief_constraints() -> None:
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.STORYBOARD,
        brief=Brief(
            prompt="生成一条咖啡机广告",
            target_platform="douyin",
            aspect_ratio="9:16",
            duration_seconds=24,
            style="真实晨光",
            audience="通勤白领",
            product_name="便携咖啡机",
            summary="主打清晨通勤场景",
            selling_points=["30秒出杯", "轻量便携"],
        ),
        upstream_content="场次 1：主角赶地铁前需要一杯稳定好喝的咖啡。场次 4：立即购买。",
    )

    prompt = MockModelArkAdapter.build_storyboard_prompt(request)

    for expected in [
        "主角赶地铁前需要一杯稳定好喝的咖啡",
        "立即购买",
        "便携咖啡机",
        "douyin",
        "9:16",
        "24s",
        "真实晨光",
        "通勤白领",
        "30秒出杯、轻量便携",
        "镜头时长、画面描述、主体/场景、运镜、旁白、音效和转场建议",
        "不得单独输出 camera_movement、sound 或 transition_recommendation 字段",
        "容差不超过 0.5 秒",
    ]:
        assert expected in prompt


def test_storyboard_payload_merges_known_detail_fields_into_description() -> None:
    payload = BytePlusModelArkAdapter._parse_text_payload(
        json.dumps(
            {
                "title": "广告分镜",
                "content": "完整分镜",
                "storyboard_shots": [
                    {
                        "project_id": "project-1",
                        "index": 1,
                        "title": "开场",
                        "description": "产品进入画面。",
                        "visual_prompt": "产品特写",
                        "narration": "旁白",
                        "duration_seconds": 3,
                        "camera_movement": "缓慢推进",
                        "sound": "环境声",
                        "transition_recommendation": "淡入",
                    }
                ],
            },
            ensure_ascii=False,
        )
    )

    assert payload.storyboard_shots[0].description == (
        "产品进入画面。\n"
        "Camera movement: 缓慢推进\n"
        "Sound: 环境声\n"
        "Transition recommendation: 淡入"
    )


def test_storyboard_payload_still_rejects_unknown_extra_fields() -> None:
    with pytest.raises(ValidationError, match="extra_forbidden"):
        BytePlusModelArkAdapter._parse_text_payload(
            json.dumps(
                {
                    "title": "广告分镜",
                    "content": "完整分镜",
                    "storyboard_shots": [
                        {
                            "project_id": "project-1",
                            "index": 1,
                            "title": "开场",
                            "description": "产品进入画面。",
                            "visual_prompt": "产品特写",
                            "narration": "旁白",
                            "duration_seconds": 3,
                            "unknown_camera_field": "不可接受",
                        }
                    ],
                },
                ensure_ascii=False,
            )
        )


def test_storyboard_payload_recovers_missing_visual_prompt_from_description() -> None:
    payload = BytePlusModelArkAdapter._parse_text_payload(
        json.dumps(
            {
                "title": "广告分镜",
                "content": "完整分镜",
                "storyboard_shots": [
                    {
                        "project_id": "project-1",
                        "index": 1,
                        "title": "开场",
                        "description": "产品在晨光中进入画面。",
                        "narration": "旁白",
                        "duration_seconds": 3,
                    }
                ],
            },
            ensure_ascii=False,
        )
    )

    assert payload.storyboard_shots[0].visual_prompt == "产品在晨光中进入画面。"


def test_storyboard_payload_rebuilds_server_owned_identity_and_index() -> None:
    payload = BytePlusModelArkAdapter._parse_text_payload(
        json.dumps(
            {
                "title": "广告分镜",
                "content": "完整分镜",
                "storyboard_shots": [
                    {
                        "project_id": "invented-project",
                        "index": 9,
                        "description": "第一镜头。",
                        "visual_prompt": "第一镜头视觉。",
                        "duration_seconds": 3,
                    },
                    {
                        "description": "第二镜头。",
                        "visual_prompt": "第二镜头视觉。",
                        "duration_seconds": 3,
                    },
                ],
            },
            ensure_ascii=False,
        ),
        project_id="project-1",
    )

    assert [shot.index for shot in payload.storyboard_shots] == [1, 2]
    assert {
        shot.project_id for shot in payload.storyboard_shots
    } == {"project-1"}


def test_english_storyboard_prompt_enforces_english_structured_fields() -> None:
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.STORYBOARD,
        brief=Brief(
            prompt="Create a conversion ad for BluePeak X1",
            target_language=TargetLanguage.EN,
            target_platform="TikTok",
            aspect_ratio="16:9",
            duration_seconds=23,
            style="natural morning light",
            audience="urban commuters",
            product_name="BluePeak X1",
        ),
        upstream_content=(
            "Scene 1: Avery Chen needs coffee. Scene 4: Try BluePeak X1 now."
        ),
    )

    prompt = MockModelArkAdapter.build_storyboard_prompt(request)

    for expected in [
        "Write title and content in English",
        "Write every shot title, description, visual_prompt, and narration in English",
        "Avery Chen",
        "BluePeak X1",
        "subject / setting",
        "camera movement",
        "within 0.5 seconds",
    ]:
        assert expected in prompt
    assert "使用中文" not in prompt
    assert "完整中文分镜" not in prompt


def test_mock_english_storyboard_output_is_english_and_keeps_duration_contract() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.STORYBOARD,
        brief=Brief(
            prompt="Create a conversion ad for BluePeak X1",
            target_language=TargetLanguage.EN,
            target_platform="TikTok",
            aspect_ratio="16:9",
            duration_seconds=23,
            style="natural morning light",
            audience="urban commuters",
            product_name="BluePeak X1",
        ),
        upstream_content=(
            "Scene 1: Avery Chen needs coffee. Scene 4: Try BluePeak X1 now."
        ),
    )

    result = asyncio.run(adapter.generate_text(request))
    shots = result.storyboard_shots

    assert result.title == "BluePeak X1 Storyboard"
    assert "Avery Chen needs coffee" in result.content
    assert [shot.index for shot in shots] == [1, 2, 3, 4]
    assert abs(sum(shot.duration_seconds for shot in shots) - 23) <= 0.5
    assert all(shot.duration_seconds > 0 for shot in shots)
    assert all((shot.narration or "").startswith("Voice-over:") for shot in shots)
    structured_text = " ".join(
        [
            result.title,
            result.content,
            *[
                " ".join(
                    [
                        shot.title,
                        shot.description,
                        shot.visual_prompt,
                        shot.narration or "",
                    ]
                )
                for shot in shots
            ],
        ]
    )
    assert "BluePeak X1" in structured_text
    assert not re.search(r"[\u4e00-\u9fff]", structured_text)


def test_mock_storyboard_output_reflects_script_and_duration_constraints() -> None:
    adapter = MockModelArkAdapter(_settings())
    request = TextGenerationRequest(
        project_id="project-1",
        stage=Stage.STORYBOARD,
        brief=Brief(
            prompt="生成一条咖啡机广告",
            target_platform="douyin",
            aspect_ratio="9:16",
            duration_seconds=23,
            style="真实晨光",
            audience="通勤白领",
            product_name="便携咖啡机",
            selling_points=["30秒出杯", "轻量便携"],
        ),
        upstream_content="主角赶地铁前需要咖啡，产品出现后快速出杯，最后 CTA 立即购买。",
    )

    result = asyncio.run(adapter.generate_text(request))

    assert result.stage == Stage.STORYBOARD
    assert result.title == "便携咖啡机 分镜脚本"
    for expected in [
        "剧本依据",
        "主角赶地铁前需要咖啡",
        "商品：便携咖啡机",
        "平台：douyin",
        "比例：9:16",
        "总时长：23s",
        "风格：真实晨光",
        "受众：通勤白领",
        "主体/场景",
        "运镜",
        "音效/转场",
        "旁白",
        "视觉提示",
    ]:
        assert expected in result.content

    shots = result.storyboard_shots
    assert [shot.index for shot in shots] == [1, 2, 3, 4]
    assert all(shot.duration_seconds > 0 for shot in shots)
    assert abs(sum(shot.duration_seconds for shot in shots) - 23) <= 0.5
    assert all((shot.narration or "").startswith("旁白：") for shot in shots)
    assert all(re.search(r"[\u4e00-\u9fff]", shot.visual_prompt) for shot in shots)
    assert "主角赶地铁前需要咖啡" in shots[0].description
    assert "便携咖啡机" in shots[1].description
    assert result.metadata["has_upstream"] is True


class MismatchedStoryboardDurationAdapter:
    async def generate_text(self, request: TextGenerationRequest) -> GeneratedTextResult:
        return GeneratedTextResult(
            stage=Stage.STORYBOARD,
            title="Storyboard",
            content="storyboard",
            storyboard_shots=[
                StoryboardShotCreate(
                    project_id=request.project_id,
                    index=1,
                    title="Opening",
                    description="Opening shot",
                    visual_prompt="Opening visual",
                    narration="Opening narration",
                    duration_seconds=5,
                    status=Status.DRAFT,
                ),
                StoryboardShotCreate(
                    project_id=request.project_id,
                    index=2,
                    title="Product",
                    description="Product shot",
                    visual_prompt="Product visual",
                    narration="Product narration",
                    duration_seconds=5,
                    status=Status.DRAFT,
                ),
                StoryboardShotCreate(
                    project_id=request.project_id,
                    index=3,
                    title="CTA",
                    description="CTA shot",
                    visual_prompt="CTA visual",
                    narration="CTA narration",
                    duration_seconds=3,
                    status=Status.DRAFT,
                ),
            ],
        )

    async def stream_text(
        self,
        request: TextGenerationRequest,
    ):
        yield ModelArkStreamEvent(
            kind="completed",
            result=await self.generate_text(request),
        )


class InvalidStoryboardBusinessValidationAdapter:
    raw_output = (
        '{"title":"分镜","content":"正文","storyboard_shots":'
        '[{"index":1,"duration_seconds":0}]}'
    )

    async def generate_text(self, request: TextGenerationRequest) -> GeneratedTextResult:
        invalid_shot = StoryboardShotCreate.model_construct(
            project_id=request.project_id,
            index=1,
            title="Opening",
            description="Opening shot",
            visual_prompt="Opening visual",
            narration="Opening narration",
            duration_seconds=0,
            status=Status.DRAFT,
        )
        result = GeneratedTextResult(
            stage=Stage.STORYBOARD,
            title="Storyboard",
            content="storyboard",
            storyboard_shots=[invalid_shot],
        )
        result._raw_output = self.raw_output
        return result

    async def stream_text(
        self,
        request: TextGenerationRequest,
    ):
        yield ModelArkStreamEvent(
            kind="completed",
            result=await self.generate_text(request),
        )


@pytest.mark.parametrize("streaming", [False, True])
def test_storyboard_business_validation_tls_records_private_raw_output(
    monkeypatch,
    streaming: bool,
) -> None:
    sink = _capture_tls_events(monkeypatch)
    adapter = InvalidStoryboardBusinessValidationAdapter()
    service = ModelArkGenerationService(adapter=adapter)
    brief = Brief(
        prompt="生成一条咖啡机广告",
        duration_seconds=30,
        product_name="便携咖啡机",
    )

    async def run() -> None:
        if streaming:
            async for _ in service.stream_storyboard(
                "project-1",
                brief,
                "有效剧本正文",
            ):
                pass
            return
        await service.generate_storyboard(
            "project-1",
            brief,
            "有效剧本正文",
        )

    with pytest.raises(
        ModelArkTextParseError,
        match="duration must be greater than 0",
    ):
        asyncio.run(run())

    assert len(sink.events) == 1
    event = sink.events[0]
    assert event["event"] == "aigc.text_generation.response_validation_failed"
    assert event["stage"] == Stage.STORYBOARD.value
    assert event["validation_error_type"] == "ModelArkTextParseError"
    assert event["output_text"] == adapter.raw_output
    result = asyncio.run(
        adapter.generate_text(
            TextGenerationRequest(
                project_id="project-1",
                stage=Stage.STORYBOARD,
                brief=brief,
                upstream_content="有效剧本正文",
            )
        )
    )
    assert "_raw_output" not in result.model_dump()


def test_storyboard_generation_service_normalizes_duration_mismatch() -> None:
    service = ModelArkGenerationService(adapter=MismatchedStoryboardDurationAdapter())

    result = asyncio.run(
        service.generate_storyboard(
            "project-1",
            Brief(
                prompt="生成一条咖啡机广告",
                duration_seconds=30,
                product_name="便携咖啡机",
            ),
            "有效剧本正文",
        )
    )

    durations = [shot.duration_seconds for shot in result.shots]
    assert durations == [11.54, 11.54, 6.92]
    assert sum(durations) == 30


def test_storyboard_stream_normalizes_duration_mismatch() -> None:
    service = ModelArkGenerationService(adapter=MismatchedStoryboardDurationAdapter())

    async def collect() -> list[object]:
        return [
            event
            async for event in service.stream_storyboard(
                "project-1",
                Brief(
                    prompt="生成一条咖啡机广告",
                    duration_seconds=30,
                    product_name="便携咖啡机",
                ),
                "有效剧本正文",
            )
        ]

    events = asyncio.run(collect())
    completed = events[-1].result
    assert isinstance(completed, StoryboardGenerationResult)
    assert [shot.duration_seconds for shot in completed.shots] == [
        11.54,
        11.54,
        6.92,
    ]
