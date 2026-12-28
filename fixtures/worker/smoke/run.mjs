// Runs tests/runtime/smoke.ts in workerd against the built package: `pnpm test:smoke`, after
// `pnpm build` in the repo root and `pnpm install` here.
//
// Unlike the vitest suite in ../test, which needs nodejs_compat for its own internals, this
// Worker runs with no compatibility flags. Do not add any: that is what is being tested.
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

const server = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [
    {
      config: {
        name: "diffbot-typescript-runtime-smoke",
        main: "smoke/worker.mjs",
        compatibility_date: "2025-04-01",
        compatibility_flags: [],
      },
    },
  ],
});

try {
  await server.listen();
  const response = await server.fetch("/");
  const text = await response.text();
  if (!response.ok) throw new Error(`workerd answered ${response.status}: ${text}`);
  console.log(text);
} finally {
  await server.close();
}
