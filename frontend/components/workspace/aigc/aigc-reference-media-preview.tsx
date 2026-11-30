import { AudioLines, ImageIcon, Video } from "lucide-react";
import type { ReferenceAssetKind } from "@/lib/api-types";
import { cn } from "@/lib/utils";

export function AigcReferenceMediaPreview({ kind, title, src, className }: {
  kind: ReferenceAssetKind; title: string; src: string | null; className?: string;
}) {
  const Icon = kind === "audio" ? AudioLines : kind === "video" ? Video : ImageIcon;
  return <span className={cn("relative grid shrink-0 place-items-center overflow-hidden rounded bg-card text-muted-foreground", className)}>
    {kind === "image" && src ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img alt={title} className="absolute inset-0 size-full object-contain" loading="lazy" src={src} />
    ) : kind === "video" && src ? <video aria-label={title} className="absolute inset-0 size-full object-contain"
      muted playsInline preload="metadata" src={src} />
      : <Icon aria-hidden="true" className="size-4" />}
  </span>;
}
