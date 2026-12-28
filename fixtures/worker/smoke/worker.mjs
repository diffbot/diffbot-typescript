// Runs the shared smoke test inside a Worker. Importing by package name goes through the real
// "exports" map, via this fixture's link:../.. dependency. See ./run.mjs.
import * as sdk from "@diffbot/typescript";
import { runSmoke } from "../../../tests/runtime/smoke.ts";

export default {
  async fetch() {
    try {
      const passed = await runSmoke(sdk);
      return new Response(`${passed.map((name) => `✓ ${name}`).join("\n")}\n${passed.length} runtime checks passed`);
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  },
};
