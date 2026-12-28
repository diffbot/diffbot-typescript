#!/usr/bin/env node
// Fails the build if the core entry (dist/index.js, dist/index.cjs) reaches a Node builtin.
// Bundles each file the way a browser or Workers bundler would and rejects every import of a
// builtin, with or without the "node:" prefix, however it is written (import, export from,
// import(), require()). tsup does not catch this itself: it turns "node:os" into "os", leaves
// it external and reports success.

import { isBuiltin } from "node:module";
import { build } from "esbuild";

const files = ["dist/index.js", "dist/index.cjs"];
const found = new Set();

for (const file of files) {
  await build({
    entryPoints: [file],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    logLevel: "error",
    plugins: [
      {
        name: "find-node-builtins",
        setup({ onResolve }) {
          onResolve({ filter: /.*/ }, ({ path, kind }) => {
            if (kind === "entry-point" || !(path.startsWith("node:") || isBuiltin(path))) return undefined;
            found.add(`${file}: ${path} (${kind})`);
            return { path, external: true };
          });
        },
      },
    ],
  });
}

if (found.size > 0) {
  console.error(`✘ the core entry references node builtins:\n  ${[...found].join("\n  ")}`);
  console.error("\nThe core entry must stay runtime-neutral. Node-only code belongs in src/node/**.");
  process.exit(1);
}

console.log("✓ core entry is free of node builtins");
