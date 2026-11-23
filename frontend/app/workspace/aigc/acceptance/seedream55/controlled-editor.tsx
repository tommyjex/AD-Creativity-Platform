"use client";

import { useEffect, useState } from "react";
import { AigcEditor } from "@/components/workspace/aigc/aigc-editor";
import { apiClient } from "@/lib/api-client";
import type { AigcPipeline } from "@/lib/aigc/types";

// Development fixture only: the browser harness owns every API response.
export function Seedream55ControlledEditor() {
  const [pipeline, setPipeline] = useState<AigcPipeline | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const id = new URLSearchParams(window.location.search).get("pipelineId");
      if (!id?.startsWith("s55-controlled-pipeline-")) {
        throw new Error("Invalid controlled fixture ID");
      }
      return apiClient.getAigcPipeline(id);
    };
    void load().then(
      (loaded) => { if (active) setPipeline(loaded); },
      () => { if (active) setFailed(true); }
    );
    return () => { active = false; };
  }, []);
  if (failed) return <p role="alert">受控验收画布加载失败</p>;
  if (!pipeline) return <p role="status">正在加载受控验收画布</p>;
  return (
    <div className="h-[calc(100dvh-4rem)] overflow-hidden [&>main]:!h-full" data-testid="seedream55-controlled-fixture">
      <AigcEditor entity={pipeline} mode="pipeline" />
    </div>
  );
}
