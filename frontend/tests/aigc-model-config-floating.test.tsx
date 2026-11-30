import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createPortal } from "react-dom";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AigcModelConfigFloating, isModelConfigInteractiveTarget, modelConfigPosition } from "@/components/workspace/aigc/aigc-model-config-floating";

const rect = (left: number, top: number, width: number, height: number) => ({
  left, top, right: left + width, bottom: top + height, width, height
});
afterEach(() => vi.restoreAllMocks());

describe("model configuration screen geometry", () => {
  it("uses 12px below and a stable 440px width independent of node zoom", () => {
    expect(modelConfigPosition(rect(184, 60, 1256, 840), rect(284, 160, 160, 100), 300))
      .toMatchObject({ left: 100, top: 212, width: 440, placement: "below" });
    expect(modelConfigPosition(rect(184, 60, 1256, 840), rect(284, 160, 320, 200), 300)?.width).toBe(440);
  });
  it("prefers above, clamps edges and constrains tall content", () => {
    expect(modelConfigPosition(rect(0, 0, 834, 1000), rect(790, 800, 100, 150), 400))
      .toMatchObject({ left: 382, top: 388, placement: "above" });
    expect(modelConfigPosition(rect(0, 0, 834, 500), rect(0, 0, 320, 240), 900))
      .toMatchObject({ left: 12, top: 12, maxHeight: 476, placement: "clamped" });
  });
  it("centers the 680px image composer on the node and clamps it at canvas edges", () => {
    const canvas = rect(184, 60, 1256, 840);
    expect(modelConfigPosition(canvas, rect(600, 160, 320, 100), 300, true))
      .toMatchObject({ left: 236, width: 680, top: 212, placement: "below" });
    expect(modelConfigPosition(canvas, rect(190, 160, 100, 100), 300, true)?.left).toBe(12);
    expect(modelConfigPosition(canvas, rect(1340, 160, 100, 100), 300, true)?.left).toBe(564);
  });
  it("uses the gap below when the image composer is too tall to fit", () => {
    expect(modelConfigPosition(rect(0, 120, 1440, 630), rect(460, 235, 520, 280), 511, true))
      .toMatchObject({ left: 380, top: 407, maxHeight: 211, placement: "below", scrollPanel: true });
  });
  it("uses a side gap or a separate surface when neither vertical gap is usable", () => {
    expect(modelConfigPosition(rect(0, 120, 1440, 520), rect(460, 240, 520, 320), 511, true))
      .toMatchObject({ left: 992, width: 436, placement: "side" });
    expect(modelConfigPosition(rect(0, 120, 390, 520), rect(20, 240, 350, 320), 511, true))
      .toMatchObject({ left: 0, top: 0, width: 390, maxHeight: 520, placement: "takeover" });
  });
  it("uses a 70% canvas-height mobile bottom sheet with reachable footer", () => {
    expect(modelConfigPosition(rect(0, 60, 390, 784), rect(20, 100, 320, 240), 900))
      .toMatchObject({ left: 12, width: 366, top: 223.20000000000005, maxHeight: 548.8, placement: "bottom" });
    expect(modelConfigPosition(rect(0, 0, 640, 900), rect(20, 20, 320, 240), 300)?.placement).toBe("below");
  });
  it("closes only when the node is wholly offscreen", () => {
    const canvas = rect(100, 100, 900, 600);
    expect(modelConfigPosition(canvas, rect(-220, 100, 320, 240), 300)).toBeNull();
    expect(modelConfigPosition(canvas, rect(-219, 100, 320, 240), 300)).not.toBeNull();
  });
});

function Harness({ close = vi.fn() }: { close?: () => void }) {
  const canvas = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  const [auxiliary, setAuxiliary] = useState(false);
  return <div ref={canvas} data-testid="canvas">
    <div className="react-flow__node" data-id="model"><span>Model surface</span></div>
    <button onClick={() => undefined}>Outside action</button>
    {open ? <AigcModelConfigFloating canvas={canvas} nodeId="model" title="LLM"
      onClose={() => { close(); setOpen(false); }} footer={<button>Generate</button>}>
      <textarea aria-label="Prompt" />
      <select aria-label="Native model"><option>Model A</option></select>
      <button onClick={() => setAuxiliary(true)}>Open auxiliary</button>
      {auxiliary ? createPortal(<div role="dialog" data-state="open" onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); setAuxiliary(false); }
      }}>
        <button>Portal choice</button>
      </div>, document.body) : null}
    </AigcModelConfigFloating> : null}
  </div>;
}

function mockGeometry() {
  let anchor = rect(100, 100, 320, 240);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return (this.classList.contains("react-flow__node") ? anchor : rect(0, 0, 1440, 900)) as DOMRect;
  });
  return (next: ReturnType<typeof rect>) => { anchor = next; };
}

describe("floating interaction boundary", () => {
  it("anchors mobile panels to the bottom through content and breakpoint changes", async () => {
    let canvasBounds = rect(0, 120, 834, 992);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return (this.classList.contains("react-flow__node")
        ? rect(100, 200, 260, 220) : canvasBounds) as DOMRect;
    });
    render(<Harness />);
    const panel = screen.getByTestId("aigc-model-config-floating");
    await waitFor(() => expect(panel).toHaveStyle({ width: "440px" }));
    act(() => { canvasBounds = rect(0, 120, 390, 724); });
    await waitFor(() => expect(panel).toHaveStyle({ width: "366px", bottom: "12px" }));
    expect(panel.style.top).toBe("");
    act(() => { canvasBounds = rect(0, 120, 834, 992); });
    await waitFor(() => expect(panel).toHaveStyle({ width: "440px" }));
    expect(panel.style.bottom).toBe("");
  });
  it("keeps its own node, form and React-owned portal open, then executes an outside action", async () => {
    mockGeometry();
    const close = vi.fn();
    render(<Harness close={close} />);
    await waitFor(() => expect(screen.getByTestId("aigc-model-config-floating")).toBeVisible());
    fireEvent.pointerDown(screen.getByText("Model surface"));
    fireEvent.pointerDown(screen.getByRole("textbox", { name: "Prompt" }));
    fireEvent.click(screen.getByRole("button", { name: "Open auxiliary" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Portal choice" }));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-model-config-owner", "model");
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("button", { name: "Portal choice" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(close).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside action" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
  it("defers first Escape for native selects, then closes the float", async () => {
    mockGeometry();
    const close = vi.fn();
    render(<Harness close={close} />);
    await waitFor(() => expect(screen.getByTestId("aigc-model-config-floating")).toBeVisible());
    const select = screen.getByRole("combobox");
    fireEvent.pointerDown(select);
    fireEvent.keyDown(select, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(select, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });
  it("follows viewport movement and closes offscreen without altering coordinates", async () => {
    const move = mockGeometry();
    const close = vi.fn();
    render(<Harness close={close} />);
    await waitFor(() => expect(screen.getByTestId("aigc-model-config-floating")).toHaveStyle({ left: "100px", top: "352px" }));
    act(() => move(rect(220, 50, 160, 120)));
    await waitFor(() => expect(screen.getByTestId("aigc-model-config-floating")).toHaveStyle({ left: "220px", top: "182px", width: "440px" }));
    act(() => move(rect(1440, 50, 160, 120)));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
  it("does not leak wheel, Delete or Backspace into canvas handlers", async () => {
    mockGeometry();
    const wheel = vi.fn();
    const key = vi.fn();
    render(<div onWheel={wheel} onKeyDown={key}><Harness /></div>);
    await waitFor(() => expect(screen.getByTestId("aigc-model-config-floating")).toBeVisible());
    const prompt = screen.getByRole("textbox");
    fireEvent.wheel(prompt, { deltaY: 100 });
    fireEvent.keyDown(prompt, { key: "Delete" });
    fireEvent.keyDown(prompt, { key: "Backspace" });
    expect(wheel).not.toHaveBeenCalled();
    expect(key).not.toHaveBeenCalled();
  });
  it("recognizes interactive controls, ports and nodrag descendants", () => {
    const { container } = render(<div><button><span>Run</span></button><div className="react-flow__handle" /><div className="nodrag"><span>Control</span></div><p>Surface</p></div>);
    expect(isModelConfigInteractiveTarget(screen.getByText("Run"))).toBe(true);
    expect(isModelConfigInteractiveTarget(container.querySelector(".react-flow__handle"))).toBe(true);
    expect(isModelConfigInteractiveTarget(screen.getByText("Control"))).toBe(true);
    expect(isModelConfigInteractiveTarget(screen.getByText("Surface"))).toBe(false);
  });
});
