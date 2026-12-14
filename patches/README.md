# Pierre word-diff and host-fold patch

`@pierre/diffs` is pinned to **1.6.2**. Bun applies the adjacent patch through
`package.json`'s `patchedDependencies`; `bun install --frozen-lockfile` reproduces it.

The design follows the host-defined range request in
[pierrecomputer/pierre#1146](https://github.com/pierrecomputer/pierre/issues/1146).
This is a local experimental implementation, not that author's prototype or an
upstream-supported API.

## Responsibility split

- Biff parses TypeScript and caches import regions by source/metadata version in
  `src/client/folds/importFolds.ts`. Expansion state uses original old/new source coordinates.
- `resolveFoldedRanges(file)` supplies sorted, non-overlapping inclusive **unified
  indexes** for the renderer's actual metadata. This callback also runs after native
  full-source hydration; cached classification makes repeated calls inexpensive.
- Pierre's normal render iterator emits a native-style separator for each range.
  Collapsed line nodes and their gutters are never emitted; the separator adds one
  rendered grid row. Original source coordinates remain unchanged.
- Biff receives ordinary bubbled button clicks through `data-fold-toggle`, changes
  controlled expansion state, and supplies a new resolver callback identity.
  No import folding traverses or modifies the browser's rendered rows.
- Biff's existing DOM-based scrolling, comment previews, and deletion strips remain
  separate from import classification and folding.

## Scope and tradeoffs

Supported: read-only, unified `FileDiff`, including Pierre's native virtual windows.
Split views and editing reject active folds explicitly. Biff's own comment overlay
uses original source coordinates and explicitly expands a fold when jumping to a comment.

Pierre provides virtualization. Our `VirtualizedFileDiff` changes account for the
rows and separator heights introduced by host folds, including incremental window
trimming. The remaining layout fixes notify the virtualizer after font metrics
change, reconcile CSS-expanded deletion strips, and clamp overscan at EOF to avoid
rebuilding an unchanged window.

This removes DOM/layout work and creation of hidden import rows. It does **not**
avoid Pierre's earlier syntax-tokenization work. Classification can also require a
full-source fetch for a partial import declaration; Biff waits before mounting the
renderer and reuses that request for native context loading.

## Highlighting and word diffs

`src/diffHighlights.ts` selects Pierre's built-in Highlights backend. We no longer
patch cross-renderer syntax caching or speculatively highlight every review file.
Pierre retains its own renderer cache and lazy off-screen row construction.

The `word-block` patch compares small uneven replacement blocks across line breaks,
then passes its spans through Pierre's native decoration pipeline. Large blocks use
native `word-alt` highlighting. The patch also adds opt-in `onDiffTiming` diagnostics
for syntax, word comparisons, row assembly, serialization, and DOM commits. Biff no longer
passes `onDiffTiming`, so these hooks are unused; drop them the next time the patch is regenerated.

## Native text selection

The host marks an active drag with `data-biff-selecting`, so the renderer protects
the initial collapsed caret before the drag has a range.

During selection, the virtual window includes both selected endpoints. Full DOM
commits reuse unchanged source rows and their text nodes, inserting new rows around
them without detaching survivors. Restoring a public `Selection` after replacing
`innerHTML` is insufficient: the browser's internal mouse-drag anchor is already
lost. Source coordinates, rather than unified indexes, identify retained rows across
hydration. Review decorations on those rows survive too.

Only an explicit selection widens the mounted range. Clearing it restores normal
virtualization on the next render. This temporarily trades extra mounted rows for
correct native drag/Copy behavior; it does not disable virtualization generally.

## Editing

An edit session resets the measured row heights of a simple-virtualized `FileDiff`:
when it starts and replaces the working diff, and again on the first edit. The patch
captures a layout anchor before each reset, in `render`, `applyDocumentChange`, and
`escalateEditSessionRender`, as Pierre already does for its advanced virtualizer. Biff's
`getLayoutAnchor` returns the caret's line while editing, so that line stays where it is.

## Updating

Review every patched dependency file on each upgrade. Do not loosen the pinned
version without rebasing the patch. Keep the native separator structure, grid row
count, and original coordinates intact.

Checks:

```sh
bun install --frozen-lockfile
bun test test/unit/importGroups.test.ts test/unit/hostFolds.test.ts test/unit/blockWordDiff.test.ts test/unit/diffHighlights.test.ts test/unit/fullSourceDiff.test.ts
bun run test:browser test/browser/imports.spec.ts test/browser/virtualization.spec.ts test/browser/syntax-highlighting.spec.ts test/browser/frozen-diff.spec.ts
bun run build --logLevel error
```

`bun patch --commit` can include unrelated package-manager cache markers or bundled
type-file removals. Review the patch and remove those artifacts before committing.
