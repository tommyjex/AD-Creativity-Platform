# Task5 Integration

Shared API for Task4:

```tsx
import { AigcSubtitlePreview } from "@/components/workspace/aigc/aigc-subtitle-preview";

<AigcSubtitlePreview asset={asset} title={title} compact={false} />
```

`asset: AigcResultAsset`, `title: string`, optional `compact: boolean` and `className: string`.
Uses cancellable React Query with a five-minute freshness window; cache key includes asset ID and safe content URL.
Preserves SRT timecodes and multiline text, downloads the original asset.
Parser exported as `parseSrtPreview` from `@/lib/aigc/subtitle-preview`.

Task5 owns flow-node, result-projection, editor-store and run-scope.
Task4 owns editor dispatch and should replace its private subtitle renderer/parser with this shared component.
No changes to aigc-editor.tsx by Task5.
Task4 integration boundary: widening projection modality to subtitle requires excluding
`modalityProjection.modality === "subtitle"` before passing to the existing
image/video/audio `ModalityAsset` (`aigc-editor.tsx`, previously line 3881).
Dispatch subtitle results to the shared preview instead.

Verification plan:
- Vitest: projections, run isolation, detach/undo/redo, concurrent dirty configuration merges, typed subtitle connections, preview parsing/caching/cancellation.
- TypeScript and scoped ESLint, with complete logs under `/tmp`.
- Preserve existing 4px gesture threshold, image contain and native video controls.

## Verified

- `/tmp/task5-vitest.log`: 9 suites, 162 tests passed. Includes canvas immediate text/SRT output and history clearing, shared preview cancellation/cache, managed detach/undo/redo/rebase, dirty local model configuration plus server additions, geometry/selection/extra edges, and existing native controls/contain regressions.
- `/tmp/task5-multitrack-vitest.log`: 3 suites, 50 tests passed.
- `/tmp/task5-typecheck.log`: full TypeScript check passed on the latest shared workspace.
- `/tmp/task5-eslint.log`: scoped ESLint passed.
- `/tmp/task5-diff-check.log`: diff check passed.
- No billed providers, commits, or changes to Task4-owned editor/local/floating configuration files.

## Integration Follow-Up

- `/tmp/task5-integration-vitest.log`: broader shared-workspace snapshot yielded 80 passed, 28 failed across editor/local-input integration tests; standalone floating suite passed.
- Representative editor failures: old single-click inspector assumptions cannot find `从此节点运行` or the `结果` tab. Local-input failures include missing asset selector `选择图片：Picture B`. Task4 owns these integration files.
- Task4 has excluded subtitle from the image/video/audio renderer, resolving the TypeScript boundary. Its private subtitle renderer/parser still exists; replace it with the shared export to get the same multiline, cached, cancellable behavior in the inspector.
- 5.1 and 5.2 checked from scoped evidence. 5.3 remains unchecked pending floating-context integration acceptance, despite dirty configuration, selection, viewport, geometry, extra-edge and native-media regressions passing.
- Task6 multi-viewport Playwright acceptance and production build were not run by Task5.
