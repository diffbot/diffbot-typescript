import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url));

// Conformance suite (LAW-01..LAW-16). Separate from vitest.config.ts because it is much
// slower than the unit tests; run it with `pnpm test:oracles`.
export default defineConfig({
  test: {
    dir: "oracles",
    include: ["laws/**/*.oracle.ts"],
    // A token in the environment must not reach a history that sets none.
    env: { DIFFBOT_API_TOKEN: "", DIFFBOT_TOKEN: "" },
  },
  resolve: {
    // The oracles judge the source, through the package's two public entry points.
    alias: [
      { find: /^@diffbot\/typescript\/node$/, replacement: source("node/index.ts") },
      { find: /^@diffbot\/typescript$/, replacement: source("index.ts") },
    ],
  },
});
