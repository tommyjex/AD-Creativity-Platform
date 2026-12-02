import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { AigcModel3DPreview } from "../../components/workspace/aigc/aigc-model3d-preview";
import { AigcModel3DViewer } from "../../components/workspace/aigc/aigc-model3d-viewer";
import { useAigcNodeSurfaceActivation } from "../../components/workspace/aigc/aigc-node-gesture";
import { encodeModel3DGLB, model3DBoxFixture } from "../fixtures/model3d-glb";
import type { Model3DPreviewSource } from "../../lib/aigc/model3d-preview";
import "../../app/globals.css";

const fixture = model3DBoxFixture(true);
const scenario = new URLSearchParams(location.search).get("scenario");
if (scenario === "external") {
  fixture.buffer = encodeModel3DGLB({ ...fixture.json, images: [{ uri: "https://attacker.invalid/private-model" }] }, fixture.binary);
} else if (scenario === "compressed") {
  fixture.buffer = encodeModel3DGLB({ ...fixture.json, extensionsUsed: ["KHR_draco_mesh_compression"] }, fixture.binary);
} else if (scenario === "corrupt") {
  new DataView(fixture.buffer).setUint32(0, 0, true);
}
const nativeFetch = window.fetch.bind(window);
let fetchCount = 0;
window.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes("/fixture.glb")) {
    fetchCount++;
    document.documentElement.dataset.glbRequests = String(fetchCount);
    if (scenario === "slow") await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, 500);
      init?.signal?.addEventListener("abort", () => {
        window.clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
    return new Response(fixture.buffer, { headers: { "Content-Type": "model/gltf-binary" } });
  }
  return nativeFetch(input, init);
};
document.documentElement.dataset.fixtureBytes = String(fixture.buffer.byteLength);
document.documentElement.dataset.glbRequests = "0";

const source: Model3DPreviewSource = {
  assetId: "browser-box", contentVersion: "v1", format: "glb", glbUrl: "/fixture.glb",
  downloadUrl: "/fixture.glb", fileName: "deterministic-textured-box.glb",
  byteSize: fixture.buffer.byteLength, textureMaxDimension: 1
};
const coverCanvas = document.createElement("canvas");
coverCanvas.width = 2;
coverCanvas.height = 2;
const existingCover = coverCanvas.toDataURL("image/webp");

function Harness() {
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState(true);
  const [auto, setAuto] = useState(scenario === "slow");
  const [cover, setCover] = useState<Blob | null>(null);
  const [version, setVersion] = useState(1);
  const gesture = useAigcNodeSurfaceActivation(() => setOpen(true));
  const current = { ...source, contentVersion: `v${version}`, ...(scenario === "non-glb" ? { format: "obj" } : {}) };
  return (
    <main style={{ padding: 24 }}>
      <h1>Isolated Model3D Acceptance</h1>
      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", margin: "16px 0" }}>
        <button onClick={() => setOpen(true)}>Open viewer</button>
        <button onClick={() => setShow((value) => !value)}>Toggle visibility</button>
        <button onClick={() => setAuto((value) => !value)}>Toggle automatic covers</button>
        <button onClick={() => setVersion((value) => value + 1)}>New version</button>
      </div>
      <output data-testid="thumbnail">{cover ? `${cover.type}:${cover.size}` : "none"}</output>
      <div {...gesture} role="group" aria-label="3D model entry" tabIndex={0}
        onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); setOpen(true); } }}
        style={{ width: 280, height: 210 }}>
        <AigcModel3DPreview source={current} visible={show} autoThumbnail={auto}
          onThumbnail={scenario === "readonly" ? undefined : (thumbnail) => setCover(thumbnail.blob)} />
      </div>
      {scenario === "covers" ? Array.from({ length: 20 }, (_, i) => (
        <div key={i} style={{ width: 140, height: 105, display: "inline-block" }}>
          <AigcModel3DPreview source={{
            ...source, assetId: `covered-${i}`, thumbnailUrl: existingCover,
            glbUrl: null, previewUnavailableReason: "Static library card"
          }} visible />
        </div>
      )) : null}
      <AigcModel3DViewer source={current} open={open} onOpenChange={setOpen}
        onThumbnail={scenario === "readonly" ? undefined : (thumbnail) => setCover(thumbnail.blob)} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><Harness /></React.StrictMode>);
