import { setDefaultTimeout } from "bun:test";
import { mkdir } from "node:fs/promises";
import { preloadHighlighter } from "@pierre/diffs";
import { diffHighlightOptions } from "../../src/shared/preferences";

// Pierre's first highlighter wins process-wide, even for later explicit preferences.
// Renderer tests must exercise the backend the browser uses, regardless of file order.
await preloadHighlighter({
  preferredHighlighter: diffHighlightOptions.preferredHighlighter,
  themes: [diffHighlightOptions.theme],
  langs: [],
});

// Tests create their temporary databases and repositories under this directory; fresh CI runners lack it.
await mkdir("/tmp/opencode", { recursive: true });

// Bun's default is 5 seconds for tests and hooks alike. The e2e suite's beforeEach runs jj and starts an agent
// session, which can take longer on a busy CI runner. When a hook times out, Bun kills processes the suite
// spawned, including its shared Chromium and Vite, so every later test fails too.
setDefaultTimeout(15_000);
