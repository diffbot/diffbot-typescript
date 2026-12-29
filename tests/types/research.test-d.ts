import { describe, expectTypeOf, it } from "vitest";
import { DiffbotClient, research, type ResearchOptions, type ResearchResult } from "../../src/index.js";

declare const db: DiffbotClient;

describe("research() types", () => {
  it("resolves to a ResearchResult", () => {
    expectTypeOf(research(db, "q")).resolves.toEqualTypeOf<ResearchResult>();
  });

  it("has no model, tools or output-format options", () => {
    expectTypeOf<keyof ResearchOptions>().toEqualTypeOf<"messages" | "timeout" | "signal">();
  });
});
