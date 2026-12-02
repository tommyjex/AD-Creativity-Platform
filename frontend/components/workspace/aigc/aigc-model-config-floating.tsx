"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ScreenRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function modelConfigPosition(canvas: ScreenRect, node: ScreenRect, height: number, wideComposer = false,
  preferredWidth = wideComposer ? 680 : 440) {
  if (node.right <= canvas.left || node.left >= canvas.right ||
      node.bottom <= canvas.top || node.top >= canvas.bottom) return null;
  const width = Math.max(0, Math.min(preferredWidth, canvas.width - 24));
  const mobile = canvas.width < 640;
  const maxHeight = Math.max(0, mobile ? canvas.height * 0.7 : canvas.height - 24);
  if (wideComposer) {
    const gap = 12;
    const belowStart = node.bottom - canvas.top + gap;
    const aboveEnd = node.top - canvas.top - gap;
    const belowRoom = canvas.height - gap - belowStart;
    const aboveRoom = aboveEnd - gap;
    const desiredHeight = Math.min(height, maxHeight);
    const centeredLeft = Math.max(gap, Math.min(
      node.left - canvas.left + (node.width - width) / 2,
      canvas.width - width - gap
    ));
    const minStackRoom = Math.min(desiredHeight, 176);
    if (belowRoom >= minStackRoom || aboveRoom >= minStackRoom) {
      const below = belowRoom >= desiredHeight ||
        (aboveRoom < desiredHeight && belowRoom >= aboveRoom);
      const available = Math.min(maxHeight, below ? belowRoom : aboveRoom);
      return {
        placement: below ? mobile ? "bottom" : "below" : "above",
        left: centeredLeft,
        top: below ? belowStart : aboveEnd - Math.min(height, available),
        width,
        maxHeight: available,
        scrollPanel: height > available
      };
    }
    const rightStart = node.right - canvas.left + gap;
    const leftEnd = node.left - canvas.left - gap;
    const rightRoom = canvas.width - gap - rightStart;
    const leftRoom = leftEnd - gap;
    const right = rightRoom >= leftRoom;
    const sideWidth = Math.min(width, Math.max(rightRoom, leftRoom));
    if (sideWidth >= 320) {
      const top = Math.max(gap, Math.min(node.top - canvas.top, canvas.height - gap - desiredHeight));
      return {
        placement: "side",
        left: right ? rightStart : leftEnd - sideWidth,
        top,
        width: sideWidth,
        maxHeight: Math.min(maxHeight, canvas.height - gap - top),
        scrollPanel: true
      };
    }
    // With no usable gap around the node, use the whole canvas as a dedicated
    // configuration surface instead of drawing a floating card over the node.
    return { placement: "takeover", left: 0, top: 0,
      width: canvas.width, maxHeight: canvas.height, scrollPanel: true };
  }
  const visibleHeight = Math.min(height, maxHeight);
  const below = node.bottom - canvas.top + 12;
  const above = node.top - canvas.top - visibleHeight - 12;
  return {
    placement: mobile ? "bottom" : below + visibleHeight <= canvas.height - 12 ? "below" : above >= 12 ? "above" : "clamped",
    width: mobile ? Math.max(0, canvas.width - 24) : width,
    maxHeight,
    scrollPanel: false,
    left: mobile ? 12 : Math.max(12, Math.min(
      node.left - canvas.left,
      canvas.width - width - 12
    )),
    top: mobile ? Math.max(12, canvas.height - visibleHeight - 12) :
      Math.max(12, Math.min(
        below + visibleHeight <= canvas.height - 12 ? below : above,
        canvas.height - visibleHeight - 12
      ))
  };
}

export function isModelConfigInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest(
    "button, input, textarea, select, a, video, audio, [role='button'], [role='combobox'], [contenteditable='true'], .react-flow__handle, .nodrag"
  ));
}

// React capture follows portal ownership, unlike DOM containment. Mark the
// auxiliary root as well so Escape can defer to its own dismissable layer.
export function markModelConfigPortal(target: EventTarget | null, owner: string) {
  if (!(target instanceof Element)) return;
  const portal = target.closest("[role='dialog'], [data-radix-popper-content-wrapper], [role='listbox']");
  if (portal) portal.setAttribute("data-model-config-owner", owner);
}

export function AigcModelConfigFloating({
  canvas, nodeId, modelType, title, children, footer, onClose
}: {
  canvas: React.RefObject<HTMLElement | null>;
  nodeId: string;
  modelType?: string;
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const videoComposer = modelType === "video_generation";
  const wideComposer = modelType === "image_to_image" || modelType === "audio_generation" || modelType === "model3d_generation" || videoComposer;
  const composerWidth = videoComposer ? 900 : wideComposer ? 680 : 440;
  const ownedEvents = useRef(new WeakSet<Event>());
  const nativeSelectOpen = useRef(false);
  const [position, setPosition] = useState<ReturnType<typeof modelConfigPosition>>(null);

  useLayoutEffect(() => {
    let frame = 0;
    let previous = "";
    let foundAnchor = false;
    function measure() {
      const container = canvas.current;
      const anchor = container ? Array.from(container.querySelectorAll<HTMLElement>(
        ".react-flow__node[data-id]"
      )).find((element) => element.getAttribute("data-id") === nodeId) : null;
      if (!anchor && foundAnchor) { onClose(); return; }
      if (container && anchor && panel.current) {
        foundAnchor = true;
        const bounds = container.getBoundingClientRect();
        // Zero-size layout is possible during initial mounting.
        if (bounds.width && bounds.height) {
          const naturalHeight = Array.from(panel.current.children).reduce(
            (sum, child) => sum + (child as HTMLElement).scrollHeight, 0
          ) + 2;
          const next = modelConfigPosition(bounds, anchor.getBoundingClientRect(), naturalHeight, wideComposer, composerWidth);
          if (!next) { onClose(); return; }
          const signature = JSON.stringify(next);
          if (signature !== previous) {
            previous = signature;
            setPosition(next);
          }
        }
      }
      frame = requestAnimationFrame(measure);
    }
    measure();
    return () => cancelAnimationFrame(frame);
  }, [canvas, wideComposer, composerWidth, nodeId, onClose]);

  useEffect(() => {
    let mounted = true;
    function outside(event: Event) {
      if (ownedEvents.current.has(event)) return;
      const target = event.target;
      if (target instanceof Element) {
        const anchor = target.closest(".react-flow__node");
        if (anchor?.getAttribute("data-id") === nodeId) return;
        if (target.closest("[data-model-config-owner]")?.getAttribute("data-model-config-owner") === nodeId) return;
      }
      onClose();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // The reference menu hides during composition, but Escape still belongs to the IME.
      if (event.isComposing || event.keyCode === 229 ||
        (event.target instanceof Element && event.target.closest("[data-reference-composing]"))) return;
      if (nativeSelectOpen.current && event.target instanceof HTMLSelectElement) {
        nativeSelectOpen.current = false;
        return;
      }
      // Snapshot before Radix unmounts its top layer in the same key event.
      if (document.querySelector("[role='dialog'][data-state='open'], [data-radix-popper-content-wrapper], [role='listbox']")) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    const capturePointer = (event: Event) => {
      // Defer until React's portal capture has marked ownership, even when
      // the clicked control stops native bubbling.
      queueMicrotask(() => { if (mounted) outside(event); });
    };
    document.addEventListener("pointerdown", capturePointer, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      mounted = false;
      document.removeEventListener("pointerdown", capturePointer, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [nodeId, onClose]);

  return (
    <section
      aria-label={`${title}配置`}
      className={cn("nodrag nopan nowheel absolute z-40 flex flex-col border border-[#343a43] bg-[#181b20] text-foreground shadow-xl shadow-black/40",
        position?.scrollPanel ? "overflow-y-auto overscroll-contain" : "overflow-hidden",
        position?.placement === "takeover" ? "rounded-none" : "rounded-xl")}
      data-testid="aigc-model-config-floating"
      data-model-config-owner={nodeId}
      data-model-type={modelType}
      data-placement={position?.placement}
      ref={panel}
      style={position ? {
        left: position.left,
        top: position.placement === "bottom" ? undefined : position.top,
        bottom: position.placement === "bottom" ? 12 : undefined,
        width: position.width,
        height: position.placement === "takeover" ? position.maxHeight : undefined,
        maxHeight: position.maxHeight
      } : { visibility: "hidden", width: composerWidth }}
      onPointerDownCapture={(event) => {
        ownedEvents.current.add(event.nativeEvent);
        markModelConfigPortal(event.target, nodeId);
        nativeSelectOpen.current = event.target instanceof HTMLSelectElement;
      }}
      onKeyDownCapture={(event) => {
        if (event.target instanceof HTMLSelectElement && ["ArrowDown", "ArrowUp", " ", "Enter"].includes(event.key)) {
          nativeSelectOpen.current = true;
        }
      }}
      onFocusCapture={(event) => markModelConfigPortal(event.target, nodeId)}
      onChangeCapture={() => { nativeSelectOpen.current = false; }}
      onBlurCapture={() => { nativeSelectOpen.current = false; }}
      onWheel={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Delete" || event.key === "Backspace") event.stopPropagation();
      }}
    >
      <header className={cn("flex shrink-0 items-center justify-between border-b border-[#30353d] px-4 py-2",
        position?.scrollPanel && !videoComposer && "sticky top-0 z-10 bg-[#181b20]")}>
        <h2 className="truncate text-xs font-semibold">{title}</h2>
        <Button aria-label="关闭模型配置" className="h-7 w-7" onClick={onClose} size="icon" variant="ghost">
          <X className="h-3.5 w-3.5" />
        </Button>
      </header>
      <div className={position?.scrollPanel ? "shrink-0 p-4" : "min-h-0 overflow-y-auto overscroll-contain p-4"}>{children}</div>
      <footer className={wideComposer
        ? "shrink-0 border-t border-[#30353d] bg-black/15 px-4 py-3 [container-type:inline-size]"
        : "shrink-0 border-t border-[#30353d] px-4 py-3"}>{footer}</footer>
    </section>
  );
}
