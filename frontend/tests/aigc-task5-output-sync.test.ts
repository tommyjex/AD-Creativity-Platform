import { describe, expect, it, vi } from "vitest";
import { AutosaveCoordinator } from "@/lib/aigc/autosave-coordinator";
import { isValidAigcConnection } from "@/lib/aigc/connection-validation";
import { AIGC_NODE_REGISTRY_BY_TYPE } from "@/lib/aigc/node-registry";
import { AIGC_MODEL_OUTPUT_MATERIALIZATION, AIGC_MODEL_PRIMARY_OUTPUTS } from "@/lib/aigc/types";
import { createAigcEditorStore, deriveAigcModalityNodeMode, mergeAigcServerRevision, type AigcEditorSnapshot } from "@/lib/aigc/editor-store";
import { projectAigcEffectiveText, projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import { createAigcRunProjection, selectAigcProjectionRunIds } from "@/lib/aigc/run-scope";
import type {
  AigcEdge,
  AigcPipelineDefinitionV2,
  AigcPipelineRunDetail,
  AigcPipelineRunNode,
  AigcTaskResult,
  AigcV2Node
} from "@/lib/aigc/types";

it("uses one eight-family materialization map without changing asset port modalities", () => {
  expect(AIGC_MODEL_PRIMARY_OUTPUTS).toBe(AIGC_MODEL_OUTPUT_MATERIALIZATION);
  expect(Object.keys(AIGC_MODEL_OUTPUT_MATERIALIZATION)).toHaveLength(8);
  expect(AIGC_MODEL_OUTPUT_MATERIALIZATION.audio_generation).toEqual({ nodeType: "audio", outputHandle: "audio" });
  for (const [type, output] of Object.entries(AIGC_MODEL_OUTPUT_MATERIALIZATION)) {
    const portType = output.nodeType === "text" ? "text" : `${output.nodeType}_asset`;
    expect(AIGC_NODE_REGISTRY_BY_TYPE.get(type)?.outputs).toContainEqual(
      expect.objectContaining({ id: output.outputHandle, type: portType })
    );
    expect(AIGC_NODE_REGISTRY_BY_TYPE.get(output.nodeType)?.inputs).toContainEqual(
      expect.objectContaining({ id: output.outputHandle, type: portType })
    );
  }
});

function fixture(type: "text" | "subtitle" | "audio") {
  const model: AigcV2Node = type === "text" ? {
    id: "model",
    type: "llm",
    config: { model: "doubao-seed-evolving", system_prompt: "", temperature: 0.7, local_prompt: "base" },
    position: { x: 0, y: 0 },
    size: { width: 240, height: 160 }
  } : type === "audio" ? {
    id: "model", type: "audio_generation",
    config: { model: "seed-audio-1.0", format: "mp3", sample_rate: 44100, speech_rate: 0, loudness_rate: 0, pitch_rate: 0, local_prompt: "base" },
    position: { x: 0, y: 0 }, size: { width: 240, height: 160 }
  } : {
    id: "model",
    type: "video_subtitle_extraction",
    config: { mode: "Subtitle", local_asset_ids: { video: ["input-video"] } },
    position: { x: 0, y: 0 },
    size: { width: 240, height: 160 }
  };
  const output = {
    id: "output",
    type,
    config: {
      ...(type === "text" ? { text: "saved content", bbox_references: [] } : { asset_id: "saved-srt" }),
      title: null,
      generated_by_model_node_id: model.id,
      generated_output_handle: type,
      generated_from_run_id: "current"
    },
    position: { x: 320, y: 0 },
    size: { width: 240, height: 160 }
  } as Extract<AigcV2Node, { type: "text" | "subtitle" | "audio" }>;
  const edge: AigcEdge = {
    id: "managed-edge",
    sourceNodeId: model.id,
    sourceHandle: type,
    targetNodeId: output.id,
    targetHandle: type
  };
  const snapshot: AigcPipelineDefinitionV2 = {
    schemaVersion: 2, nodes: [model], edges: [], viewport: { x: 0, y: 0, zoom: 1 }
  };
  const current: AigcPipelineDefinitionV2 = { ...snapshot, nodes: [model, output], edges: [edge] };
  const result: AigcTaskResult = {
    kind: type === "text" ? "text" : "assets",
    text: type === "text" ? "current run text" : null,
    text_digest: null,
    assets: type !== "text" ? [{
      asset_id: "current-srt", ordinal: 0, available: true,
      mime_type: type === "audio" ? "audio/mpeg" : "application/x-subrip", download_url: "/api/assets/current-srt/content"
    }] : []
  };
  const runNode: AigcPipelineRunNode = {
    node_id: model.id, included_in_plan: true, status: "succeeded",
    current_task_id: null, reused_from_task_id: null, input_hash: null, result, attempts: []
  };
  const detail: AigcPipelineRunDetail = {
    run: {
      id: "current", pipeline_id: "pipeline", run_number: 2, pipeline_revision: 1,
      mode: "full", start_node_id: null, source_run_id: null, source_node_id: null,
      status: "succeeded", definition_snapshot: snapshot, input_snapshot: {}, error: null,
      cancellation_requested: false, created_at: "", updated_at: "", started_at: null, finished_at: null
    },
    nodes: [runNode]
  };
  return { model, output, edge, snapshot, current, result, runNode, detail };
}

describe.each(["text", "subtitle", "audio"] as const)("managed %s output synchronization", (type) => {
  it.each([false, true])("installs the GET graph before revision acknowledgement with dirty=%s, then PUT retains additions", async (dirty) => {
    const { snapshot, current, model } = fixture(type);
    const store = createAigcEditorStore({
      definition: snapshot, entityId: "pipeline", mode: "pipeline", revision: 2, name: "", description: ""
    });
    const draft = (): AigcEditorSnapshot => ({
      definition: structuredClone(store.getState().definition), name: "", description: ""
    });
    let serverRevision = 3;
    let server = { definition: current, name: "", description: "" };
    const save = vi.fn(async ({ expectedRevision, snapshot: submitted }) => {
      if (expectedRevision !== serverRevision) throw { status: 409 };
      server = structuredClone(submitted);
      return { revision: ++serverRevision };
    });
    const coordinator = new AutosaveCoordinator<AigcEditorSnapshot>({
      initialSnapshot: draft(), initialRevision: 2,
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b), save
    });
    const unsubscribeStore = store.subscribe(() => coordinator.update(draft()));
    // Mirrors the editor's saved-state effect, including synchronous store notification.
    const unsubscribeSave = coordinator.subscribe((state) => {
      if (!state.dirty && store.getState().revision !== state.revision) {
        store.getState().markSaved(state.revision);
      }
    });
    store.getState().selectNode(model.id);
    if (dirty) {
      store.getState().moveNode(model.id, { x: 42, y: 88 });
      store.getState().setViewport({ x: 77, y: 99, zoom: 0.7 });
      if (model.type === "llm" || model.type === "audio_generation") {
        store.getState().updateNodeConfig(model.id, { ...model.config, local_prompt: "next draft" });
      } else if (model.type === "video_subtitle_extraction") {
        store.getState().updateNodeConfig(model.id, { ...model.config, local_asset_ids: { video: ["next-video"] } });
      }
    }
    try {
      await coordinator.rebase({
        snapshot: server, revision: serverRevision, merge: mergeAigcServerRevision,
        onRebase: (result) => {
          store.getState().applyServerRevision(
            { ...server, revision: result.revision },
            { draft: structuredClone(result.snapshot), dirty: result.dirty }
          );
        }
      });
      expect(store.getState().definition.nodes).toHaveLength(2);
      expect(store.getState().definition.edges).toHaveLength(1);
      expect(store.getState().selectedNodeId).toBe(model.id);
      if (dirty) {
        expect(store.getState().definition.viewport).toEqual({ x: 77, y: 99, zoom: 0.7 });
        expect(store.getState().definition.nodes[0].config).toMatchObject(
          type !== "subtitle" ? { local_prompt: "next draft" } : { local_asset_ids: { video: ["next-video"] } }
        );
      }
      // Force the post-GET PUT, even for a previously clean graph.
      store.getState().moveNode(model.id, { x: 90, y: 120 });
      await expect(coordinator.flush()).resolves.toEqual({ ok: true, revision: 4 });
      expect(save).toHaveBeenCalledTimes(1);
      expect(server.definition.nodes).toHaveLength(2);
      expect(server.definition.edges).toHaveLength(1);
    } finally {
      unsubscribeStore();
      unsubscribeSave();
      coordinator.dispose();
    }
  });

  it("rebases GET output across an in-flight stale PUT/409 and retains edits made while waiting", async () => {
    const { snapshot, current, model } = fixture(type);
    const store = createAigcEditorStore({
      definition: snapshot, entityId: "pipeline", mode: "pipeline", revision: 2, name: "", description: ""
    });
    const draft = (): AigcEditorSnapshot => ({
      definition: structuredClone(store.getState().definition),
      name: store.getState().name, description: ""
    });
    let release!: () => void;
    const heldPut = new Promise<void>((resolve) => { release = resolve; });
    let revision = 2;
    let server = draft();
    const save = vi.fn(async ({ expectedRevision, snapshot: submitted }) => {
      if (save.mock.calls.length === 1) await heldPut;
      if (expectedRevision !== revision) throw { status: 409, message: "AIGC pipeline revision conflict" };
      server = structuredClone(submitted);
      return { revision: ++revision };
    });
    const coordinator = new AutosaveCoordinator<AigcEditorSnapshot>({
      initialSnapshot: draft(), initialRevision: 2,
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b), save
    });
    const unsubscribe = store.subscribe(() => coordinator.update(draft()));
    const acknowledge = coordinator.subscribe((state) => {
      if (!state.dirty && store.getState().revision !== state.revision) store.getState().markSaved(state.revision);
    });
    try {
      store.getState().setName("pending local save");
      const pending = coordinator.flush();
      expect(save).toHaveBeenCalledTimes(1);
      // Run completes after PUT submission; materialization atomically advances the server.
      server = { ...server, definition: current };
      revision = 3;
      const received = structuredClone(server);
      const rebase = coordinator.rebase({
        snapshot: received, revision, merge: mergeAigcServerRevision,
        onRebase: (result) => store.getState().applyServerRevision(
          { ...received, revision: result.revision },
          { draft: structuredClone(result.snapshot), dirty: result.dirty }
        )
      });
      store.getState().selectNode(model.id);
      store.getState().setName("latest edit during GET/PUT race");
      store.getState().moveNode(model.id, { x: 91, y: 42 });
      store.getState().setViewport({ x: 12, y: 24, zoom: 0.8 });
      release();
      await expect(pending).resolves.toMatchObject({ ok: false, reason: "conflict", revision: 2 });
      await expect(rebase).resolves.toMatchObject({ applied: true, dirty: true, revision: 3 });
      expect(server).toEqual(received);
      expect(save).toHaveBeenCalledTimes(1);
      expect(store.getState().selectedNodeId).toBe(model.id);
      expect(store.getState().definition.viewport).toEqual({ x: 12, y: 24, zoom: 0.8 });
      await expect(coordinator.flush()).resolves.toEqual({ ok: true, revision: 4 });
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][0].expectedRevision).toBe(3);
      expect(server.name).toBe("latest edit during GET/PUT race");
      expect(server.definition.nodes).toHaveLength(2);
      expect(server.definition.nodes[0].position).toEqual({ x: 91, y: 42 });
      expect(server.definition.edges).toHaveLength(1);
    } finally {
      unsubscribe();
      acknowledge();
      coordinator.dispose();
    }
  });

  it("projects immediately from the successful or reused materializing run only", () => {
    const { current, detail } = fixture(type);
    const project = () => projectAigcModalityRunResult(detail, "output", current);
    expect(project()).toMatchObject({
      modality: type, available: true, mode: "upstream",
      ...(type === "text" ? { text: "current run text" } : { asset: { asset_id: "current-srt" } })
    });
    detail.nodes[0].status = "reused";
    expect(project()?.status).toBe("reused");
    detail.run.id = "historical";
    expect(project()).toBeNull();
    detail.run.id = "current";
    for (const status of ["failed", "canceled", "running"] as const) {
      detail.nodes[0].status = status;
      expect(project()).toBeNull();
    }
  });

  it("prefers the modality RunNode and never resurrects its failed content", () => {
    const { current, detail, result } = fixture(type);
    detail.run.definition_snapshot = current;
    const authoritative = structuredClone(result);
    if (type === "text") authoritative.text = "authoritative text";
    else authoritative.assets[0].asset_id = "authoritative-srt";
    detail.nodes.push({ ...detail.nodes[0], node_id: "output", result: authoritative });
    expect(projectAigcModalityRunResult(detail, "output", current)).toMatchObject(
      type === "text" ? { text: "authoritative text" } : { asset: { asset_id: "authoritative-srt" } }
    );
    detail.nodes[1].status = "failed";
    if (type === "text") {
      expect(projectAigcEffectiveText(detail, current, "output")?.text).toBeNull();
    } else {
      expect(projectAigcModalityRunResult(detail, "output", current)).toMatchObject({
        available: false, downloadUrl: null, asset: { available: false }
      });
    }
  });

  it("loads the source run for a new output and isolates selected history", () => {
    const { current, detail } = fixture(type);
    const history = structuredClone(detail);
    history.run.id = "history";
    history.run.run_number = 1;
    const runs = [history.run, detail.run];
    const details = new Map([[detail.run.id, detail], [history.run.id, history]]);
    expect(selectAigcProjectionRunIds(current, runs, null)).toContain("current");
    expect(createAigcRunProjection(current, runs, details, null).displayRunForNode("output")?.run.id).toBe("current");
    expect(createAigcRunProjection(current, runs, details, "history").displayRunForNode("output")).toBeNull();
    expect(createAigcRunProjection(current, runs, details, "current").displayRunForNode("output")?.run.id).toBe("current");
  });

  it("detaches atomically, preserves content, and supports undo/redo and dirty rebase", () => {
    const { current, output } = fixture(type);
    const store = createAigcEditorStore({
      definition: current, entityId: "pipeline", mode: "pipeline", revision: 1, name: "", description: ""
    });
    store.getState().removeEdge("managed-edge");
    const detached = store.getState().definition.nodes.find((node) => node.id === "output");
    expect(detached?.config).toMatchObject({
      generated_by_model_node_id: null, generated_output_handle: null, generated_from_run_id: null,
      ...(type === "text" ? { text: "saved content" } : { asset_id: "saved-srt" })
    });
    expect(deriveAigcModalityNodeMode(store.getState().definition, "output")).toBe("local");
    store.getState().undo();
    expect(store.getState().definition.nodes.find((node) => node.id === "output")?.config).toMatchObject(output.config);
    expect(store.getState().definition.edges).toHaveLength(1);
    store.getState().redo();
    const remote = structuredClone(current);
    const remoteOutput = remote.nodes[1];
    if (remoteOutput.type === "text") remoteOutput.config.text = "remote changed";
    else if (remoteOutput.type === "subtitle" || remoteOutput.type === "audio") remoteOutput.config.asset_id = "remote changed";
    store.getState().applyServerRevision({ definition: remote, revision: 2, name: "", description: "" });
    expect(store.getState().definition.edges).toHaveLength(0);
    expect(store.getState().definition.nodes.find((node) => node.id === "output")?.config).toEqual(detached?.config);
  });

  it("merges server-added outputs while retaining dirty model configuration, selection and viewport", () => {
    const { snapshot, current, model } = fixture(type);
    const store = createAigcEditorStore({
      definition: snapshot, entityId: "pipeline", mode: "pipeline", revision: 1, name: "", description: ""
    });
    store.getState().selectNode(model.id);
    if (model.type === "llm" || model.type === "audio_generation") {
      store.getState().updateNodeConfig(model.id, { ...model.config, local_prompt: "unsaved prompt" });
    } else if (model.type === "video_subtitle_extraction") {
      store.getState().updateNodeConfig(model.id, { ...model.config, local_asset_ids: { video: ["unsaved-video"] } });
    }
    store.getState().moveNode(model.id, { x: 42, y: 88 });
    store.getState().setViewport({ x: 77, y: 99, zoom: 0.7 });
    store.getState().applyServerRevision({ definition: current, revision: 2, name: "", description: "" });
    const state = store.getState();
    expect(state.dirty).toBe(true);
    expect(state.selectedNodeId).toBe(model.id);
    expect(state.definition.viewport).toEqual({ x: 77, y: 99, zoom: 0.7 });
    expect(state.definition.nodes).toHaveLength(2);
    expect(state.definition.nodes[0]).toMatchObject({
      position: { x: 42, y: 88 },
      config: type !== "subtitle" ? { local_prompt: "unsaved prompt" } : { local_asset_ids: { video: ["unsaved-video"] } }
    });
    expect(state.definition.edges).toHaveLength(1);
  });

  it("rebases managed IDs and updates content without losing geometry, title or extra edges", () => {
    const { current, model, output } = fixture(type);
    const downstream = { ...structuredClone(output), id: "downstream", config: {
      ...output.config, generated_by_model_node_id: null, generated_output_handle: null, generated_from_run_id: null
    } } as AigcV2Node;
    current.nodes.push(downstream);
    const store = createAigcEditorStore({
      definition: current, entityId: "pipeline", mode: "pipeline", revision: 1, name: "", description: ""
    });
    store.getState().selectNode(output.id);
    store.getState().moveNode(output.id, { x: 800, y: 120 });
    store.getState().resizeNode(output.id, { width: 400, height: 280 });
    store.getState().updateNodeConfig(output.id, { ...output.config, title: "local title" });
    store.getState().connect({
      id: "extra-edge", sourceNodeId: output.id, sourceHandle: type, targetNodeId: downstream.id, targetHandle: type
    });
    const remote = structuredClone(current);
    remote.nodes[1].id = "server-output";
    if (remote.nodes[1].type === "text") {
      remote.nodes[1].config.generated_from_run_id = "next-run";
      remote.nodes[1].config.text = "next content";
    }
    if (remote.nodes[1].type === "subtitle" || remote.nodes[1].type === "audio") {
      remote.nodes[1].config.generated_from_run_id = "next-run";
      remote.nodes[1].config.asset_id = "next-srt";
    }
    remote.edges[0].targetNodeId = "server-output";
    store.getState().applyServerRevision({ definition: remote, revision: 2, name: "", description: "" });
    const state = store.getState();
    expect(state.selectedNodeId).toBe("server-output");
    expect(state.definition.nodes.find((node) => node.id === "server-output")).toMatchObject({
      position: { x: 800, y: 120 }, size: { width: 400, height: 280 },
      config: { title: "local title", generated_by_model_node_id: model.id, generated_from_run_id: "next-run",
        ...(type === "text" ? { text: "next content" } : { asset_id: "next-srt" }) }
    });
    expect(state.definition.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "extra-edge", sourceNodeId: "server-output" }),
      expect.objectContaining({ targetNodeId: "server-output", sourceNodeId: model.id })
    ]));
  });
});

it("rejects non-SRT assets and mismatched generated handles", () => {
  const { detail, current } = fixture("subtitle");
  detail.nodes[0].result.assets[0].mime_type = "video/mp4";
  expect(projectAigcModalityRunResult(detail, "output", current)).toBeNull();
  detail.nodes[0].result.assets[0].mime_type = "application/x-subrip";
  current.edges[0].sourceHandle = "video";
  expect(projectAigcModalityRunResult(detail, "output", current)).toBeNull();
});

it("keeps subtitle connections typed through multi-track input", () => {
  const { current } = fixture("subtitle");
  const store = createAigcEditorStore({
    definition: current, entityId: "pipeline", mode: "pipeline", revision: 1, name: "", description: ""
  });
  store.getState().addNode("multi_track_edit", { x: 640, y: 0 });
  const id = store.getState().selectedNodeId as string;
  const nodes = store.getState().definition.nodes;
  expect(isValidAigcConnection({ source: "output", sourceHandle: "subtitle", target: id, targetHandle: "subtitles" }, nodes, current.edges)).toBe(true);
  expect(isValidAigcConnection({ source: "output", sourceHandle: "subtitle", target: id, targetHandle: "videos" }, nodes, current.edges)).toBe(false);
  expect(store.getState().connect({ id: "subtitle-track", sourceNodeId: "output", sourceHandle: "subtitle", targetNodeId: id, targetHandle: "subtitles" })).toBe(true);
});
