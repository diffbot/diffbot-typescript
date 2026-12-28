import { describe, expect, it, afterEach } from "vitest";
import { resolveTokenFromEnv } from "../src/index.js";

describe("resolveTokenFromEnv", () => {
  const originalEnv = process.env.DIFFBOT_API_TOKEN;

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.DIFFBOT_API_TOKEN;
    else process.env.DIFFBOT_API_TOKEN = originalEnv;
  });

  it("returns empty when nothing is set", () => {
    delete process.env.DIFFBOT_API_TOKEN;
    expect(resolveTokenFromEnv()).toBe("");
  });
});
