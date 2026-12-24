/**
 * This oracle owns the length of error messages. A response can hold a page of text, and an
 * error message ends up in logs, so it is capped at 500 UTF-16 units, marker included. The
 * full text stays on `body`.
 *
 *     message "Diffbot API error 500: xxx…"   // → at most 500 units, ends in "... [truncated]"
 *     error.body                              // → all of it
 */
import { APIError, crawlDownload, DiffbotClient, dql, extract } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { outcomeOf } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const CAP = 500;
const MARKER = "[truncated]";
const channels = ["json message", "plain body", "extraction error", "download error", "transport"] as const;
interface History {
  channel: (typeof channels)[number];
  length: number;
  unit: string;
  shift: string;
}

oracleProperty<History, string>({
  id: "law-09-error-message-cap",
  law: {
    statement:
      "For every response text, the message of the error it causes is at most 500 UTF-16 units long; it says that it was truncated exactly when some of the text is missing, never splits a surrogate pair, and leaves the full text on body.",
    authority:
      "LAW-09, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-09; Andrew Wessels (@shixish), 2026-12-24",
    limits: "SDK return values are never capped. Does not count tokens or say where in the text the cut falls.",
  },
  owns: ["../src/redact.ts#capMessage", "../src/errors.ts"],
  histories: {
    arbitrary: fc.record({
      channel: fc.constantFrom(...channels),
      // Around the cap, whatever prefix the message has, and far above it.
      length: fc.oneof(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 400, max: 560 }), fc.integer({ min: 5_000, max: 50_000 })),
      unit: fc.constantFrom("x", "😀", '"', "\\", "é"),
      shift: fc.constantFrom("", "a"),
    }),
    runs: 400,
    fixedSeeds: [1],
    bases: 2,
    states: ["whole", "cut"],
    constructed: channels.flatMap((channel) => [
      { name: `${channel}: short`, enters: ["whole"], build: (h: History) => ({ ...h, channel, length: 20 }) },
      { name: `${channel}: 50,000 units`, enters: ["cut"], build: (h: History) => ({ ...h, channel, length: 50_000 }) },
      ...["", "a"].map((shift) => ({
        name: `${channel}: emoji at the cut${shift ? ", shifted" : ""}`,
        enters: ["cut"],
        build: () => ({ channel, length: 560, unit: "😀", shift }),
      })),
    ]),
  },
  model: ({ length, unit, shift }) => shift + unit.repeat(Math.ceil(length / unit.length)),
  reached: ({ length }) => [...(length <= 400 ? ["whole"] : []), ...(length > CAP ? ["cut"] : [])],
  async driver({ channel, length, unit, shift }, observe) {
    const text = shift + unit.repeat(Math.ceil(length / unit.length));
    const { fetch } = recordingFetch(() => {
      switch (channel) {
        case "json message":
          return json({ message: text }, 500);
        case "plain body":
          return new Response(text, { status: 502 });
        case "transport":
          throw new TypeError(text);
        default:
          return json({ errorCode: 500, error: text });
      }
    });
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    const result = await outcomeOf<unknown>(() =>
      channel === "extraction error"
        ? extract(client, "https://example.com")
        : channel === "download error"
          ? crawlDownload(client, "job")
          : dql(client, "q"),
    );
    if (result.ok || !(result.error instanceof Error)) return;
    observe("message", result.error.message);
    observe("body", result.error instanceof APIError && channel !== "download error" ? result.error.body : null);
  },
  check({ channel }, trace, text) {
    const message = trace[0]?.value as string;
    const whole = message.includes(text);
    const body = trace[1]?.value as string | null;
    return (
      differs("message", "within the cap", message.length <= CAP, true) ??
      differs("message", "cuts announced", message.endsWith(MARKER), !whole) ??
      differs("message", "no split pair", message.isWellFormed(), true) ??
      differs("body", "body kept", body, channel === "plain body" ? text : channel === "json message" ? JSON.stringify({ message: text }) : null) ??
      pass
    );
  },
  calibrations: [
    {
      name: "no cap",
      law: "within the cap",
      history: { constructed: "json message: 50,000 units" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "message" ? { ...entry, value: "x".repeat(50_000) } : entry)),
    },
    {
      name: "a silent cut",
      law: "cuts announced",
      history: { constructed: "json message: 50,000 units" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "message" ? { ...entry, value: "x".repeat(500) } : entry)),
    },
  ],
});
