/**
 * This oracle owns the promise that a token never shows up in anything a program prints:
 * the debug forms of a client, every form of a thrown error, and the console. The easy
 * case to miss is an echo in another spelling, since a server or an HTTP library can quote
 * the request URL percent-encoded or inside escaped JSON.
 *
 *     inspect(client)                          // → no token
 *     await account(client).catch(inspect)     // → no token, whatever the server echoed
 */
import { inspect } from "node:util";
import { DiffbotClient } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { callNames, calls, outcomeOf } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const spellings = {
  raw: (token: string) => token,
  percent: (token: string) => encodeURIComponent(token),
  percentLower: (token: string) => encodeURIComponent(token).replace(/%../g, (hex) => hex.toLowerCase()),
  jsonEscaped: (token: string) => JSON.stringify(token).slice(1, -1).replaceAll("/", "\\/"),
};
type Spelling = keyof typeof spellings;

const history = fc.record({
  token: fc.string({
    unit: fc.constantFrom(..."abcdefXYZ0123456789-_.+/=%&\"\\"),
    minLength: 32,
    maxLength: 48,
  }),
  call: fc.constantFrom(...callNames),
  spelling: fc.constantFrom(...(Object.keys(spellings) as Spelling[])),
  outcome: fc.oneof(
    fc.record({
      kind: fc.constant("status" as const),
      status: fc.constantFrom(200, 302, 400, 401, 403, 404, 408, 429, 500, 503),
      where: fc.constantFrom("jsonMessage" as const, "jsonError" as const, "text" as const, "header" as const),
      padding: fc.integer({ min: 0, max: 600 }),
    }),
    fc.record({
      kind: fc.constant("transport" as const),
      where: fc.constantFrom("message" as const, "cause" as const, "property" as const, "nested" as const),
    }),
  ),
});

/** Every text a program could print for `error`, without the stack's frames: they name files, which vary. */
function printed(error: unknown): string[] {
  const texts = [String(error), inspect(error, { depth: 12, maxStringLength: null }), JSON.stringify(error) ?? ""];
  for (let at = error; at instanceof Error; at = at.cause) texts.push(at.message, at.stack ?? "");
  return texts.map((text) => text.replace(/^\s+at .*$/gm, ""));
}

oracleProperty({
  id: "law-01-token-never-in-output",
  law: {
    statement:
      "For every token, call and failure, the token appears raw or percent-encoded in no form of the thrown error (message, stack, causes, String, inspect, JSON.stringify), in no debug form of the client, and in no console output, even when the server or the HTTP library echoes it.",
    authority:
      "LAW-01, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-01; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "Raw return values are exempt, as is reading client.token or walking to a request object. Tokens shorter than 32 characters are not generated. Also checks an echo escaped inside JSON, whose parsed message would hold the raw token.",
  },
  owns: ["../src/redact.ts", "../src/errors.ts", "../src/client.ts", "../src/http.ts#raiseForStatus"],
  histories: {
    arbitrary: history,
    runs: 300,
    fixedSeeds: [1],
    states: ["status", "transport"],
    constructed: [
      { name: "echo in a status body", enters: ["status"], build: (h) => ({ ...h, outcome: { kind: "status", status: 500, where: "jsonMessage", padding: 0 } }) },
      { name: "echo at the length cap", enters: ["status"], build: (h) => ({ ...h, outcome: { kind: "status", status: 500, where: "text", padding: 460 } }) },
      { name: "echo in a cause", enters: ["transport"], build: (h) => ({ ...h, outcome: { kind: "transport", where: "cause" } }) },
    ],
  },
  // What must not be found. A half-cut token is a leak too, so its first half is included.
  model: ({ token }) => [token, encodeURIComponent(token), spellings.percentLower(token), token.slice(0, 16)],
  reached: ({ outcome }) => [outcome.kind],
  async driver({ token, call, spelling, outcome }, observe) {
    const echo = `echo ${spellings[spelling](token)} end`;
    const { fetch } = recordingFetch(() => {
      if (outcome.kind === "transport") {
        if (outcome.where === "cause") throw new TypeError("fetch failed", { cause: new Error(echo) });
        if (outcome.where === "property") throw Object.assign(new Error("x"), { url: echo });
        if (outcome.where === "nested") throw new AggregateError([new Error(echo)], "all failed");
        throw new TypeError(echo);
      }
      const { status, where, padding } = outcome;
      const pad = "p".repeat(padding);
      if (where === "header") return json({ errorCode: 1 }, status, { "x-echo": echo, "retry-after": echo });
      if (where === "text") return new Response(`${pad}${echo}`, { status });
      // Written by hand, so that an escaped spelling stays escaped in the body.
      const text = spelling === "raw" ? JSON.stringify(echo).slice(1, -1) : echo;
      const key = where === "jsonMessage" ? "message" : "error";
      return new Response(`{"errorCode":1,"${key}":"${pad}${text}"}`, { status });
    });
    const logged: string[] = [];
    const methods = ["debug", "error", "info", "log", "warn"] as const;
    const originals = methods.map((method) => console[method]);
    for (const method of methods) console[method] = (...values) => logged.push(inspect(values, { depth: 12 }));
    try {
      const client = new DiffbotClient({ token, retry: false, fetch });
      const result = await outcomeOf(() => calls[call](client));
      observe("client", [inspect(client, { depth: 12 }), JSON.stringify(client), String(client)]);
      observe("error", result.ok ? [] : printed(result.error));
    } finally {
      methods.forEach((method, i) => (console[method] = originals[i]!));
    }
    observe("console", logged);
  },
  check(_plan, trace, needles) {
    for (const { checkpoint, value } of trace) {
      const leaks = (value as string[]).filter((text) => needles.some((needle) => text.includes(needle)));
      const verdict = differs(checkpoint, "token in output", leaks, []);
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a client that prints its token",
      history: { constructed: "echo in a cause" },
      law: "token in output",
      driver({ token }, observe) {
        observe("client", [inspect({ token: `${token}` }, { maxStringLength: null })
          .replaceAll("\\\\", "\\")
          .replaceAll("\\'", "'")]);
      },
    },
  ],
});
