// Runs the runtime smoke test against the built package (run `pnpm build` first):
//
//   node tests/runtime/run.mjs
//   bun tests/runtime/run.mjs
//   deno run --no-prompt tests/runtime/run.mjs     (no permissions: the root entry needs none)
//
// For Cloudflare Workers see fixtures/worker/smoke/run.mjs. dist/ is imported by path because
// Bun applies tsconfig.json's "paths", which would map the package name to src/.
import * as sdk from "../../dist/index.js";
import { runSmoke } from "./smoke.ts";

const passed = await runSmoke(sdk);
console.log(`${passed.map((name) => `✓ ${name}`).join("\n")}\n${passed.length} runtime checks passed`);
