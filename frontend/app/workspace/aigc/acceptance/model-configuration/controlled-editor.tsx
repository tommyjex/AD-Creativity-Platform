"use client";

import { useEffect, useState } from "react";
import { AigcEditor } from "@/components/workspace/aigc/aigc-editor";
import { apiClient } from "@/lib/api-client";
import type { AigcPipeline, AigcPipelineTemplate } from "@/lib/aigc/types";

// Development-only entry: the acceptance harness owns all API responses.
export function ModelConfigurationControlledEditor() {
  const [entity, setEntity] = useState<AigcPipeline | AigcPipelineTemplate | null>(null);
  const [mode, setMode] = useState<"pipeline" | "template">("pipeline");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const search = new URLSearchParams(window.location.search);
      const id = search.get("entityId");
      if (!id?.startsWith("model-config-controlled-")) throw new Error("Invalid fixture ID");
      const nextMode = search.get("mode") === "template" ? "template" : "pipeline";
      const loaded = nextMode === "template"
        ? await apiClient.getAigcTemplate(id)
        : await apiClient.getAigcPipeline(id);
      if (active) { setMode(nextMode); setEntity(loaded); }
    };
    void load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);
  if (failed) return <p role="alert">Controlled acceptance fixture failed to load</p>;
  if (!entity) return <p role="status">Loading controlled acceptance fixture</p>;
  return (
    <div className="h-[calc(100dvh-4rem)] overflow-hidden [&>main]:!h-full"
      data-testid="model-configuration-controlled-fixture">
      <AigcEditor entity={entity} mode={mode} />
    </div>
  );
}
