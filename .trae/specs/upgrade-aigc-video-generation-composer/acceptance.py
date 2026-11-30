from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import re
import struct
import traceback
import wave
import zlib
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[3]
OUT = Path("/tmp/aigc-unified-media-acceptance")
FIXTURE = "/workspace/aigc/acceptance/seedream55"
PID = "s55-controlled-pipeline-video-composer"
NODE = "composer-video"
RID = "controlled-composer-run"
PIPELINE = f"/api/aigc/pipelines/{PID}"
MODEL = "doubao-seedance-2-5-260628"
STAMP = datetime.now(timezone.utc).isoformat()
VIEWPORTS = [(1440, 900), (834, 1112), (390, 844)]
PORTS = {"image": "reference_images", "video": "reference_videos", "audio": "reference_audios"}
MIMES = {"image": "image/png", "video": "video/mp4", "audio": "audio/wav"}
BASE_PROMPT = "Slow camera push with "
DIRECTION = "强化镜头节奏"
OPTIMIZED = "Controlled cinematic camera push: (参考@图2) then (参考@视频1) and (参考@音频1)."


def png():
    def chunk(name, body):
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", zlib.crc32(name + body))
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", 96, 64, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + b"\x60\x9d\xd0" * 96) * 64))
            + chunk(b"IEND", b""))


def wav():
    output = io.BytesIO()
    with wave.open(output, "wb") as handle:
        handle.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        handle.writeframes(struct.pack("<160h", *([600] * 80 + [-600] * 80)) * 400)
    return output.getvalue()


def asset(asset_id, kind, filename):
    return {
        "id": asset_id, "project_id": None, "task_id": None, "type": f"uploaded_{kind}",
        "status": "succeeded", "mime_type": MIMES[kind],
        "url": f"/api/assets/{asset_id}/content", "tool_asset_role": "input",
        "asset_role": None, "created_at": STAMP, "updated_at": STAMP,
        "metadata": {"origin": "aigc", "name": filename, "filename": filename,
                     "width": 96, "height": 64,
                     **({"inspection_version": 1, "duration_seconds": 6 if kind == "video" else 4}
                        if kind != "image" else {})},
    }


class Fixture:
    def __init__(self, origin, viewport, media):
        self.origin = origin
        self.media = media
        self.assets = {
            "composer-library-image": asset("composer-library-image", "image", "Library still.png"),
            "composer-library-video": asset("composer-library-video", "video", "Library clip.mp4"),
            "composer-library-audio": asset("composer-library-audio", "audio", "Library tone.wav"),
        }
        self.pipeline = {
            "id": PID, "name": "Controlled video composer", "description": "",
            "revision": 1, "source_template_id": None, "source_template_revision": None,
            "latest_run_status": None, "thumbnail_asset_id": None, "thumbnail": None,
            "created_at": STAMP, "updated_at": STAMP,
            "definition": {"schemaVersion": 2, "edges": [], "nodes": [{
                "id": NODE, "type": "video_generation", "custom_name": "Controlled video composer node",
                "position": {"x": 100, "y": 100}, "size": {"width": 260, "height": 220},
                "config": {"model": MODEL, "generation_mode": "multimodal_reference",
                           "task_type": "generate", "resolution": "720p", "aspect_ratio": "16:9",
                           "duration_seconds": 6, "generate_audio": True,
                           "local_prompt": BASE_PROMPT, "local_asset_ids": {}},
            }], "viewport": {"x": 0, "y": 0, "zoom": 1}},
        }
        self.report = {"viewport": list(viewport), "status": "NOT_RUN", "checks": [],
                       "uploads": [], "optimize": [], "generate": [], "saved_revisions": [],
                       "blocked": [], "page_errors": [], "console_errors": [], "forwarded_api": 0,
                       "forwarded_http": []}
        self.report["traffic"] = []
        self.detail = None

    @property
    def config(self):
        return self.pipeline["definition"]["nodes"][0]["config"]

    def handle(self, route):
        request = route.request
        method = request.method
        url = urlsplit(request.url)
        request_origin = f"{url.scheme}://{url.netloc}"
        path = url.path
        self.report["traffic"].append([method, request_origin, path, getattr(request, "resource_type", "offline")])
        cors = {"Access-Control-Allow-Origin": self.origin, "Access-Control-Allow-Credentials": "true",
                "Access-Control-Allow-Methods": "GET,HEAD,POST,PUT,OPTIONS",
                "Access-Control-Allow-Headers": "content-type,idempotency-key"}

        def reply(obj, status=200):
            return route.fulfill(status=status, json=obj, headers=cors)

        if url.hostname not in {"localhost", "127.0.0.1", "::1"}:
            self.report["blocked"].append([method, url.hostname, path])
            return route.abort("blockedbyclient")
        if request_origin == "http://127.0.0.1:7777" and path == "/event":
            return route.fulfill(status=204, headers=cors)
        if method == "OPTIONS" and path.startswith("/api/"):
            return route.fulfill(status=204, headers=cors)
        if method == "GET" and path == "/api/auth/setup-status":
            return reply({"initialized": True})
        if method == "GET" and path == "/api/auth/me":
            return reply({"id": "composer-test-user", "username": "composer-test", "display_name": "Composer test",
                          "role": "admin", "status": "active", "must_change_password": False,
                          "created_at": STAMP, "updated_at": STAMP, "last_login_at": None})
        if path == PIPELINE and method == "GET":
            return reply(self.pipeline)
        if path == PIPELINE and method == "PUT":
            body = request.post_data_json
            if body["expected_revision"] != self.pipeline["revision"]:
                return reply({"code": "mock_revision_conflict"}, 409)
            self.pipeline.update(definition=body["definition"], revision=self.pipeline["revision"] + 1)
            self.report["saved_revisions"].append(self.pipeline["revision"])
            self.report.setdefault("saved_snapshots", []).append(deepcopy(self.config))
            return reply(self.pipeline)
        if method == "GET" and path in {"/api/assets", "/api/tools/assets", "/api/aigc/assets/images"}:
            return reply([] if path == "/api/tools/assets" else list(self.assets.values()))
        if method == "GET" and (match := re.fullmatch(r"/api/assets/([^/]+)(?:/(content))?", path)):
            found = self.assets.get(match[1])
            if found:
                if not match[2]:
                    return reply(found)
                return route.fulfill(status=200, headers=cors, content_type=found["mime_type"],
                                     body=self.media[found["mime_type"].split("/")[0]])
        if method == "POST" and (match := re.fullmatch(r"/api/aigc/assets/(images|videos|audios)", path)):
            kind = match[1][:-1]
            raw = request.post_data_buffer
            filename = parse_qs(url.query).get("filename", [""])[0]
            if raw != self.media[kind] or request.headers.get("content-type") != MIMES[kind]:
                return reply({"code": "unexpected_upload"}, 422)
            item = asset(f"composer-uploaded-{kind}", kind, filename)
            self.assets[item["id"]] = item
            self.report["uploads"].append({"kind": kind, "filename": filename, "bytes": len(raw)})
            return reply(item, 201)
        if path == "/api/aigc/prompts/optimize" and method == "POST":
            self.report["optimize"].append(request.post_data_json)
            return reply({"optimized_text": OPTIMIZED, "optimized_reference_instructions": [],
                          "generation_type": None, "optimization_explanation": "Controlled response"})
        if path == f"{PIPELINE}/runs" and method == "GET":
            runs = [self.detail["run"]] if self.detail else []
            return reply({"items": runs, "page": 1, "page_size": 100, "total": len(runs)})
        if path == f"/api/aigc/runs/{RID}" and method == "GET" and self.detail:
            return reply(self.detail)
        if path == f"{PIPELINE}/runs" and method == "POST":
            body = request.post_data_json
            self.report["generate"].append({"request": body, "saved_config": deepcopy(self.config)})
            if body != {"mode": "from_node", "start_node_id": NODE, "expected_revision": self.pipeline["revision"]}:
                return reply({"code": "unexpected_run_scope"}, 422)
            result_id = "composer-mocked-result"
            self.assets[result_id] = asset(result_id, "video", "Controlled result.mp4")
            self.detail = {"run": {
                "id": RID, "pipeline_id": PID, "run_number": 1, "pipeline_revision": body["expected_revision"],
                "mode": "from_node", "start_node_id": NODE, "source_run_id": None, "source_node_id": None,
                "status": "succeeded", "definition_snapshot": deepcopy(self.pipeline["definition"]),
                "input_snapshot": {}, "error": None, "cancellation_requested": False,
                "created_at": STAMP, "updated_at": STAMP, "started_at": STAMP, "finished_at": STAMP,
            }, "nodes": [{
                "node_id": NODE, "included_in_plan": True, "status": "succeeded", "current_task_id": None,
                "reused_from_task_id": None, "input_hash": "mock", "error": None, "attempts": [],
                "result": {"kind": "assets", "text": None, "text_digest": None,
                           "assets": [{"asset_id": result_id, "ordinal": 0, "mime_type": "video/mp4",
                                       "available": True, "download_url": f"/api/assets/{result_id}/content"}]},
            }]}
            return reply(self.detail, 201)
        if (request_origin == self.origin and method in {"GET", "HEAD"}
                and (path.startswith(("/_next/static/", "/icons/")) or path in {FIXTURE, "/favicon.ico", "/favicon.svg", "/icon.svg"})):
            self.report["forwarded_http"].append([method, request_origin, path])
            self.report["forwarded_api"] += path.startswith("/api/")
            return route.continue_()
        self.report["blocked"].append([method, url.hostname, path])
        return reply({"code": "blocked_by_acceptance"}, 409)

    def handle_socket(self, socket):
        url = urlsplit(socket.url)
        allowed = self.origin.replace("http", "ws", 1) == f"{url.scheme}://{url.netloc}" and url.path == "/_next/hmr"
        self.report.setdefault("websockets", []).append([url.netloc, url.path, allowed])
        if allowed:
            socket.connect_to_server()
            socket.on_message(lambda _: None)


def wait_response(page, method, path):
    return page.expect_response(lambda r: r.request.method == method and urlsplit(r.url).path == path)


def pane_point(page, prefer_left=False):
    return page.locator(".react-flow__pane").evaluate(
        """(el, left) => {
          const r = el.getBoundingClientRect();
          for (const row of [.65,.75,.45,.35,.23,.85,.15,.92])
            for (const col of (left ? [.18,.26,.33,.41,.55] : [.75,.85,.65,.3,.2,.45])) {
              const x = r.left+r.width*col, y = r.top+r.height*row;
              if (document.elementFromPoint(x,y) === el) return {x,y};
            }
          return null;
        }""", prefer_left)


def pan_node(page, node, target_x, target_y):
    box = node.bounding_box()
    point = pane_point(page, target_x > box["x"])
    assert point, "No empty canvas point for user pan"
    page.mouse.move(point["x"], point["y"])
    page.mouse.down()
    page.mouse.move(point["x"] + target_x - box["x"] - box["width"] / 2,
                    point["y"] + target_y - box["y"], steps=12)
    page.mouse.up()


def geometry(page, panel, node, viewport, edge=False):
    expect(panel).to_be_visible()
    box, canvas, anchor = panel.bounding_box(), panel.locator("..").bounding_box(), node.bounding_box()
    placement = panel.get_attribute("data-placement")
    width, height = viewport
    assert 0 <= box["x"] and box["x"] + box["width"] <= width + 1
    assert 0 <= box["y"] and box["y"] + box["height"] <= height + 1
    assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1")
    assert panel.evaluate("el => el.scrollWidth <= el.clientWidth + 1"), "Composer contents overflow horizontally"
    if placement != "takeover":
        assert box["width"] <= 901
        assert box["x"] >= canvas["x"] + 11
        assert box["x"] + box["width"] <= canvas["x"] + canvas["width"] - 11
    if not edge and width == 1440:
        assert abs(box["width"] - 900) <= 1
        assert abs(box["x"] + box["width"]/2 - anchor["x"] - anchor["width"]/2) <= 2
        assert placement == "below", f"Roomy desktop placement: {placement}"
        assert box["y"] >= anchor["y"] + anchor["height"] + 11
    return {"placement": placement, "width_px": round(box["width"]), "x": round(box["x"])}


def pick_asset(page, port, title):
    port.get_by_role("button", name=re.compile("资产库")).click()
    dialog = page.get_by_role("dialog").filter(has=page.get_by_role("button", name=re.compile(re.escape(title))))
    dialog.get_by_role("button", name=re.compile(re.escape(title))).click()
    dialog.get_by_role("button", name="确认选择", exact=True).click()
    expect(dialog).to_be_hidden()


def select_mention(page, editor, query, expected, keyboard=False, diagnostics=None):
    editor.press("End")
    page.keyboard.insert_text(" ")
    page.keyboard.type("@")
    page.keyboard.insert_text(query)
    if diagnostics is not None:
        diagnostics.append(editor.evaluate("""el => {
          const sel = window.getSelection();
          return { focused: document.activeElement === el, active: document.activeElement?.outerHTML.slice(0, 240),
            content: el.textContent, caret: [sel.anchorNode?.nodeName, sel.anchorNode?.textContent?.slice(0,100), sel.anchorOffset],
            control: el.getAttribute('aria-controls'), menus: [...document.querySelectorAll('[data-image-reference-menu]')]
              .map(menu => ({text: menu.textContent, hidden: !!menu.closest('[aria-hidden=true]'), rect: menu.getBoundingClientRect().toJSON()})) };
        }"""))
    menu = page.get_by_role("listbox").filter(has=page.get_by_role("option", name=re.compile(expected)))
    option = menu.get_by_role("option", name=re.compile(expected))
    expect(option).to_have_count(1)
    if keyboard:
        expect(menu.get_by_role("option")).to_have_count(1)
        editor.press("ArrowDown")
        editor.press("Enter")
    else:
        option.click()
    expect(menu).to_be_hidden()
    expect(editor).to_contain_text("@" + expected)


def verify(page, fixture, viewport):
    checks = fixture.report["checks"]
    label = "x".join(map(str, viewport))

    def step(name):
        fixture.report["stage"] = name
        print(f"{label} {name}", flush=True)

    step("load actual editor")
    response = page.goto(f"{fixture.origin}{FIXTURE}?pipelineId={PID}", wait_until="networkidle", timeout=45000)
    assert response and response.ok, f"Fixture HTTP status: {response.status if response else None}"
    expect(page.get_by_test_id("aigc-editor-header")).to_be_visible(timeout=20000)
    node = page.locator(f'.react-flow__node[data-id="{NODE}"]')
    expect(node).to_be_visible()
    page.locator(".react-flow__controls-fitview").click()
    pane_box = page.locator(".react-flow__pane").bounding_box()
    pan_node(page, node, pane_box["x"] + pane_box["width"] / 2, pane_box["y"] + 84)
    panel = page.get_by_test_id("aigc-model-config-floating")

    def open_panel():
        node.click(position={"x": 5, "y": 5})
        expect(panel).to_have_attribute("data-model-type", "video_generation")
        expect(panel).to_have_attribute("data-placement", re.compile(r".+"))

    step("centered and edge layout")
    open_panel()
    checks.append({"centered": geometry(page, panel, node, viewport)})
    if (point := pane_point(page)) is not None:
        page.mouse.click(point["x"], point["y"])
    else:
        panel.get_by_role("button", name="关闭模型配置").click()
    expect(panel).to_be_hidden()
    pan_node(page, node, pane_box["x"] + pane_box["width"] - node.bounding_box()["width"] / 2 - 8,
             pane_box["y"] + 84)
    open_panel()
    checks.append({"edge": geometry(page, panel, node, viewport, edge=True)})
    panel.get_by_role("button", name="关闭模型配置").click()
    pan_node(page, node, pane_box["x"] + pane_box["width"] / 2, pane_box["y"] + 84)
    open_panel()

    def port(kind):
        return panel.locator('[data-model-input-port="reference_media"]')

    editor = panel.get_by_role("textbox", name="提示词", exact=True)
    generate = panel.get_by_test_id("aigc-model-config-execute")
    step("upload and select sample media")
    expect(panel.locator('input[type="file"]')).to_have_count(1)
    expect(panel.get_by_role("button", name="从资产库选择参考素材")).to_have_count(1)
    for kind, name in (("image", "Upload still.png"), ("audio", "Local tone.wav")):
        with wait_response(page, "POST", f"/api/aigc/assets/{kind}s") as event:
            port(kind).locator('input[type="file"]').set_input_files(
                {"name": name, "mimeType": MIMES[kind], "buffer": fixture.media[kind]})
        assert event.value.ok
        expect(port(kind).get_by_role("button", name=re.compile("移除参考" + {"image": "图片", "audio": "音频"}[kind]))).to_have_count(1)
    pick_asset(page, port("image"), "Library still.png")
    pick_asset(page, port("video"), "Library clip.mp4")
    expect(port("image").get_by_role("button", name=re.compile("移除参考图片"))).to_have_count(2)
    expect(port("video").get_by_role("button", name=re.compile("移除参考视频"))).to_have_count(1)
    assert port("image").evaluate("(e) => e.compareDocumentPosition(e.closest('section').querySelector('[data-model-input-port=prompt]')) & Node.DOCUMENT_POSITION_FOLLOWING")
    assert editor.evaluate("(e) => e.compareDocumentPosition(e.closest('section').querySelector('footer')) & Node.DOCUMENT_POSITION_FOLLOWING")
    for name in ("模型", "生成模式", "任务类型", "分辨率", "宽高比", "时长"):
        expect(panel.locator("footer").get_by_role("combobox", name=re.compile("^"+name))).to_be_visible()
    generate.click(trial=True)
    checks.append({"media_and_bottom_controls": "PASS"})

    step("insert references, dismiss menu, then reorder")
    editor.click()
    select_mention(page, editor, "Upload", "图片1", keyboard=True)
    select_mention(page, editor, "clip", "视频1")
    panel.get_by_role("button", name="放大模型提示词").click()
    dialog = page.get_by_role("dialog", name="模型提示词")
    enlarged = dialog.get_by_role("textbox", name="模型提示词放大编辑器")
    enlarged.click()
    select_mention(page, enlarged, "Local", "音频1", keyboard=True,
                   diagnostics=fixture.report.setdefault("enlarged_mention_diagnostics", []))
    enlarged.press("End")
    page.keyboard.type(" @")
    expect(page.get_by_role("listbox")).to_be_visible()
    enlarged.press("Escape")
    expect(page.get_by_role("listbox")).to_be_hidden()
    expect(dialog).to_be_visible()
    enlarged.press("Escape")
    expect(dialog).to_be_hidden()
    expect(panel).to_be_visible()
    port("image").get_by_role("button", name=re.compile(r"(前移|上移).+2")).click()
    expect(editor).to_contain_text("@图片2")
    expect(editor).to_contain_text("@视频1")
    expect(editor).to_contain_text("@音频1")
    checks.append({"mentions_compact_expanded_escape_reorder": "PASS"})

    step("optimize current node with mocked response")
    panel.get_by_role("button", name="AI 优化提示词").click()
    direction = page.get_by_role("textbox", name=re.compile("优化方向"))
    expect(direction).to_be_visible()
    direction.fill(DIRECTION)
    optimize_dialog = page.get_by_role("dialog").filter(has=direction)
    candidates = optimize_dialog.get_by_role("button", name=re.compile(r"(开始|确认|立即|提交)?优化(提示词)?$"))
    with wait_response(page, "POST", "/api/aigc/prompts/optimize") as event:
        candidates.click()
    assert event.value.ok
    expect(editor).to_contain_text("Controlled cinematic")
    assert not fixture.report["generate"], "Optimization must not create a generation run"
    assert len(fixture.report["optimize"]) == 1
    payload = fixture.report["optimize"][0]
    assert payload["target_node_id"] == NODE and payload["target_type"] == "video_generation"
    assert payload["optimization_direction"] == DIRECTION
    expected_config = {"model": MODEL, "generation_mode": "multimodal_reference", "task_type": "generate",
                       "duration_seconds": 6, "aspect_ratio": "16:9", "generate_audio": True}
    assert all(payload["target_config"].get(key) == value for key, value in expected_config.items())
    assert all(marker in payload["text"] for marker in ("(参考@图2)", "(参考@视频1)", "(参考@音频1)"))
    references = payload["target_config"]["references"]
    assert [(r["role"], r["ordinal"]) for r in references] == [
        ("reference_image", 1), ("reference_image", 2), ("reference_video", 1), ("reference_audio", 1)]
    assert all(r.get("source_type") == "local" for r in references)
    expect(editor).to_contain_text("@图片2")
    expect(editor).to_contain_text("@视频1")
    expect(editor).to_contain_text("@音频1")
    checks.append({"optimize_typed_payload_and_no_implicit_generation": "PASS"})
    page.screenshot(path=str(OUT / f"{label}-optimized.png"), full_page=True)

    step("submit mock node run and consume result")
    with wait_response(page, "POST", f"{PIPELINE}/runs") as event:
        generate.click()
    assert event.value.ok
    assert len(fixture.report["generate"]) == 1
    config = fixture.report["generate"][0]["saved_config"]
    assert config["local_asset_ids"] == {
        "reference_images": ["composer-library-image", "composer-uploaded-image"],
        "reference_videos": ["composer-library-video"], "reference_audios": ["composer-uploaded-audio"]}
    assert "Controlled cinematic" in config["local_prompt"]
    assert [part["name"] for part in config["local_prompt_parts"] if part["type"] == "reference"] == [
        "Upload still.png", "Library clip.mp4", "Local tone.wav"]
    inspector = page.get_by_test_id("aigc-inspector")
    expect(inspector).to_be_visible()
    expect(inspector.get_by_role("combobox", name="运行历史")).to_have_value(RID)
    expect(inspector.get_by_role("group", name=f"节点日志：{NODE}").get_by_text("已完成", exact=True)).to_be_visible()
    result = node.get_by_role("link", name=re.compile("下载视频"))
    expect(result).to_have_attribute("href", re.compile(r"^/api/assets/composer-mocked-result/content\?"))
    fixture.report["result_evidence"] = {"status": "Run #1 已完成", "download": result.get_attribute("href")}
    checks.append({"generate_owned_mock_run_from_saved_snapshot": "PASS"})
    assert not fixture.report["blocked"], fixture.report["blocked"]
    assert fixture.report["forwarded_api"] == 0
    assert not fixture.report["page_errors"], fixture.report["page_errors"]
    assert not fixture.report["console_errors"], fixture.report["console_errors"]
    page.screenshot(path=str(OUT / f"{label}-mock-run.png"), full_page=True)


def offline_guard_check(origin, media):
    fixture = Fixture(origin, VIEWPORTS[0], media)

    def request(method, url, *, json_body=None, raw=None, headers=None):
        from types import SimpleNamespace
        route = SimpleNamespace(
            request=SimpleNamespace(method=method, url=url, post_data_json=json_body,
                                    post_data_buffer=raw, headers=headers or {}),
            fulfill=lambda **response: response,
            abort=lambda reason: {"abort": reason},
            continue_=lambda: {"forward": True},
        )
        return fixture.handle(route)

    assert request("POST", "https://provider.invalid/generate")["abort"] == "blockedbyclient"
    assert request("POST", "http://127.0.0.1:8000/api/unowned/run")["status"] == 409
    assert request("PUT", origin + "/api/aigc/pipelines/unowned")["status"] == 409
    assert request("GET", "http://127.0.0.1:8000/_next/static/test.js")["status"] == 409
    assert request("GET", origin + "/_next/static/test.js") == {"forward": True}
    assert request("GET", origin + PIPELINE)["json"]["id"] == PID
    upload = request("POST", origin + "/api/aigc/assets/audios?filename=Unit.wav", raw=media["audio"],
                     headers={"content-type": "audio/wav"})
    assert upload["status"] == 201 and upload["json"]["id"] == "composer-uploaded-audio"
    optimize = request("POST", origin + "/api/aigc/prompts/optimize", json_body={"target_node_id": NODE})
    assert optimize["json"]["optimized_text"] == OPTIMIZED and not fixture.report["generate"]
    scoped = {"mode": "from_node", "start_node_id": NODE, "expected_revision": 1}
    assert request("POST", origin + PIPELINE + "/runs", json_body=scoped)["json"]["run"]["status"] == "succeeded"
    assert request("GET", origin + f"/api/aigc/runs/{RID}")["json"]["run"]["id"] == RID
    assert fixture.report["forwarded_api"] == 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--implementation-ready", action="store_true")
    parser.add_argument("--origin", default="https://localhost:3000")
    parser.add_argument("--viewport", choices=["x".join(map(str, xy)) for xy in VIEWPORTS])
    args = parser.parse_args()
    url = urlsplit(args.origin)
    assert url.scheme in ("http", "https") and url.hostname in ("localhost", "127.0.0.1", "::1")
    assert not (url.username or url.password or url.path or url.query or url.fragment)
    assets = {"image": png(), "video": (ROOT / "frontend/public/acceptance/aigc-video-fullscreen.mp4").read_bytes(),
              "audio": wav()}
    source = (ROOT / "frontend/app/workspace/aigc/acceptance/seedream55/controlled-editor.tsx").read_text()
    assert "<AigcEditor" in source and 'startsWith("s55-controlled-pipeline-")' in source
    assert assets["video"][4:8] == b"ftyp" and assets["audio"][:4] == b"RIFF"
    offline_guard_check(args.origin, assets)
    if not args.implementation_ready:
        print("PREPARED_NOT_RUN: fixture protocol, synthetic media and offline routing checks passed; no browser started.")
        return

    OUT.mkdir(exist_ok=True)
    results = []
    with sync_playwright() as pw, pw.chromium.launch(headless=True) as browser:
        for viewport in VIEWPORTS:
            label = "x".join(map(str, viewport))
            if args.viewport and label != args.viewport:
                continue
            fixture = Fixture(args.origin, viewport, assets)
            with browser.new_context(viewport={"width": viewport[0], "height": viewport[1]},
                                     ignore_https_errors=True, service_workers="block") as context:
                context.route("**/*", fixture.handle)
                context.route_web_socket(re.compile(r".*"), fixture.handle_socket)
                page = context.new_page()
                page.set_default_timeout(8000)
                page.on("pageerror", lambda error: fixture.report["page_errors"].append(str(error)))
                page.on("requestfailed", lambda request: fixture.report.setdefault("request_failures", []).append(
                    [request.method, request.url, request.failure]))
                page.on("console", lambda message: fixture.report["console_errors"].append(message.text)
                        if message.type == "error" else None)
                try:
                    verify(page, fixture, viewport)
                    fixture.report["status"] = "PASS"
                except Exception as error:
                    fixture.report.update(status="FAIL", error=str(error) or type(error).__name__)
                    fixture.report["traceback"] = traceback.format_exc()
                    fixture.report["url_at_failure"] = page.url
                    print(f"{label} FAIL {fixture.report['stage']}: {fixture.report['error']}", flush=True)
                    page.screenshot(path=str(OUT / f"{label}-failure.png"), full_page=True, timeout=5000)
                results.append(fixture.report)
                (OUT / f"{label}.json").write_text(json.dumps(fixture.report, ensure_ascii=False, indent=2))
            print(f"{label}: {fixture.report['status']}", flush=True)
    raise SystemExit(any(result["status"] != "PASS" for result in results))


if __name__ == "__main__":
    main()
