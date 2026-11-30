"use client";

import { LoaderCircle, WandSparkles } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { AigcPipelineDefinitionV2 } from "@/lib/aigc/types";
import { effectiveValidationInput } from "@/lib/aigc/validation-inputs";
import { videoMediaInventory, videoPromptParts, videoPromptText } from "@/lib/aigc/video-generation";
import { decodeVideoPrompt, encodeVideoPrompt } from "@/lib/aigc/video-prompt-optimization";
import { apiClient, getUserFacingErrorMessage } from "@/lib/api-client";
import { useCanWrite } from "@/lib/auth/auth-provider";

import { buildPromptOptimizationRequest } from "./aigc-prompt-editor";
import { useAigcEditorStore, useAigcEditorStoreApi } from "./providers/aigc-editor-store-provider";

const MAX_DIRECTION_LENGTH = 2000;
const STALE_MESSAGE = "提示词、素材、连线或节点设置已变化，本次优化结果未应用。";

function videoOptimizationInput(definition: AigcPipelineDefinitionV2, nodeId: string) {
  const node = definition.nodes.find(({ id }) => id === nodeId);
  if (node?.type !== "video_generation" || effectiveValidationInput(definition, node, "prompt").wired) {
    return null;
  }
  const inventory = videoMediaInventory(definition, node);
  return {
    node,
    inventory,
    signature: JSON.stringify([
      node.config,
      inventory,
      definition.edges.filter(({ targetNodeId }) => targetNodeId === nodeId)
    ])
  };
}

type VideoOptimizationProps = {
  nodeId: string;
  disabled?: boolean;
  referenceTitles?: ReadonlyMap<string, string>;
};

export function AigcVideoPromptOptimization({
  nodeId,
  disabled = false,
  referenceTitles
}: VideoOptimizationProps) {
  return <VideoOptimizationControl key={nodeId} nodeId={nodeId} disabled={disabled} referenceTitles={referenceTitles} />;
}

function VideoOptimizationControl({ nodeId, disabled, referenceTitles }: VideoOptimizationProps) {
  const canWrite = useCanWrite();
  const blocked = disabled || !canWrite;
  const store = useAigcEditorStoreApi();
  const definition = useAigcEditorStore((state) => state.definition);
  const node = definition.nodes.find(({ id }) => id === nodeId);
  const canSubmit = !blocked && node?.type === "video_generation" &&
    Boolean(videoPromptText(videoPromptParts(node.config)).trim()) &&
    !effectiveValidationInput(definition, node, "prompt").wired;
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState("");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean } | null>(null);
  const active = useRef<{ controller: AbortController; unsubscribe: () => void } | null>(null);
  const directionId = useId();

  useLayoutEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.unsubscribe();
    request?.controller.abort();
  }, []);

  useLayoutEffect(() => {
    if (!blocked || !active.current) return;
    const { controller, unsubscribe } = active.current;
    active.current = null;
    unsubscribe();
    controller.abort();
    setPending(false);
    setOpen(false);
    setFeedback({ message: STALE_MESSAGE });
  }, [blocked]);

  function close() {
    const request = active.current;
    if (request) {
      active.current = null;
      request.unsubscribe();
      request.controller.abort();
      setPending(false);
      setFeedback({ message: "已取消优化。" });
    }
    setOpen(false);
  }

  async function optimize() {
    if (!canSubmit || active.current) return;
    const initial = store.getState();
    const input = videoOptimizationInput(initial.definition, nodeId);
    if (!input) return;
    const parts = videoPromptParts(input.node.config);
    const encoded = encodeVideoPrompt(parts, input.inventory.filter((entry) => entry.index !== null), referenceTitles);
    if (!encoded.text.trim()) return;
    if (Array.from(encoded.text).length > 20_000) {
      setFeedback({ message: "提示词太长，请缩短后再优化。", error: true });
      return;
    }

    const request = buildPromptOptimizationRequest(initial.definition, input.node, encoded.text, direction, []);
    const controller = new AbortController();
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.definition === previous.definition &&
          state.entityId === previous.entityId && state.mode === previous.mode) return;
      if (state.entityId === initial.entityId && state.mode === initial.mode &&
          videoOptimizationInput(state.definition, nodeId)?.signature === input.signature) return;
      if (active.current?.controller !== controller) return;
      active.current = null;
      unsubscribe();
      controller.abort();
      setPending(false);
      setOpen(false);
      setFeedback({ message: STALE_MESSAGE });
    });
    active.current = { controller, unsubscribe };
    setPending(true);
    setFeedback(null);
    try {
      const response = await apiClient.optimizeAigcPrompt(request, { signal: controller.signal });
      if (active.current?.controller !== controller) return;
      if (response.optimized_text === encoded.text) {
        setFeedback({ message: "当前提示词无需调整。" });
      } else {
        const next = decodeVideoPrompt(response.optimized_text, encoded);
        if (!next) {
          setFeedback({ message: "优化结果未保留原有素材引用或提示词，已保留原文。", error: true });
          return;
        }
        unsubscribe();
        store.getState().updateNodeConfig(nodeId, {
          ...input.node.config,
          local_prompt: videoPromptText(next),
          local_prompt_parts: next.some(({ type }) => type === "reference") ? next : undefined
        });
        setFeedback({ message: "提示词已优化，可撤销恢复。" });
      }
      setOpen(false);
    } catch (error) {
      if (active.current?.controller === controller) {
        setFeedback({ message: getUserFacingErrorMessage(error), error: true });
      }
    } finally {
      unsubscribe();
      if (active.current?.controller === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) close();
      else if (canSubmit && !pending) {
        setDirection("");
        setFeedback(null);
        setOpen(true);
      }
    }}>
      <DialogTrigger asChild>
        <Button aria-label="AI 优化提示词" title="AI 优化提示词" aria-busy={pending}
          className="nodrag h-6 w-6" disabled={!canSubmit || pending} size="icon" type="button" variant="ghost">
          {pending ? <LoaderCircle aria-hidden="true" className="h-3 w-3 motion-safe:animate-spin" />
            : <WandSparkles aria-hidden="true" className="h-3 w-3" />}
        </Button>
      </DialogTrigger>
      {!open && feedback && (
        <span className="text-xs text-muted-foreground" role={feedback.error ? "alert" : "status"}>
          {feedback.message}
        </span>
      )}
      <DialogContent className="nodrag nowheel max-w-md gap-4 overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle>AI 优化提示词</DialogTitle>
          <DialogDescription>优化当前视频节点的提示词，保留已绑定的素材引用。</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor={directionId}>优化方向（可选）</Label>
          <Textarea id={directionId} value={direction} disabled={pending} rows={3}
            onChange={(event) => setDirection(Array.from(event.target.value).slice(0, MAX_DIRECTION_LENGTH).join(""))} />
          {feedback && <p className="text-sm text-destructive" role="alert">{feedback.message}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>{pending ? "取消优化" : "取消"}</Button>
          <Button type="button" disabled={!canSubmit || pending} onClick={() => void optimize()}>
            {pending ? "正在优化…" : "开始优化"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
