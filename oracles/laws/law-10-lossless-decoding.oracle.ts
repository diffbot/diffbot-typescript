/**
 * This oracle owns the decoders: whatever values a response holds, and wherever the network
 * cuts it into chunks, the caller gets the same values in the same order. The traps are a
 * cut inside a UTF-8 character, and characters inside a value that look like framing.
 *
 *     ask() over 'data: {… "content":"data: a b" …}'   // → "data: a b"
 */
import { crawlDownload, DiffbotClient, dql, extract, ask, research } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { drain } from "../support/calls.js";
import { chunked, delta, recordingFetch, split } from "../support/transport.js";

const formats = ["json", "extract", "jsonl", "records", "csv", "xlsx", "ask", "research"] as const;
type Format = (typeof formats)[number];

const tricky = ["data: ", "\ndata: {}\n", "\u2028", "\u0085", "\r\n", "😀é", '"}\\', "event: error", "[DONE]", "\0"];
const text = fc.oneof(fc.string({ unit: "grapheme" }), fc.constantFrom(...tricky));

/** The parts of a response: rows for the record formats, text deltas for a stream. */
interface History {
  format: Format;
  parts: string[];
  /** A nested value, as JSON text, so that the history stays plain. */
  nested: string;
  cuts: number[];
}

const rowsOf = ({ parts, nested }: History) =>
  parts.map((part, i) => ({ id: i, [part]: part, nested: JSON.parse(nested) as unknown }));

const encoder = new TextEncoder();

/** One event of a `research` stream. */
const event = (delta: object, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`;

/** The response body for a history, encoded by hand from the wire format. */
function encode(history: History): Uint8Array {
  const { format, parts } = history;
  switch (format) {
    case "json":
      return encoder.encode(JSON.stringify({ data: rowsOf(history) }, null, 1));
    case "extract":
      return encoder.encode(JSON.stringify({ objects: rowsOf(history) }));
    case "records":
      return encoder.encode(JSON.stringify(rowsOf(history)));
    case "jsonl":
      return encoder.encode(rowsOf(history).map((row) => `${JSON.stringify(row)}\n`).join(""));
    case "csv":
      return encoder.encode(["name", ...parts].join("\n"));
    case "xlsx":
      // Bytes that are not UTF-8.
      return Uint8Array.from([0x50, 0x4b, ...encoder.encode(parts.join("")), 0xff, 0x80, 0x00]);
    case "ask":
      return encoder.encode(`${parts.map(delta).join("")}data: [DONE]\n\n`);
    case "research": {
      const events = parts.map((part) => event({ reasoning_content: part, content: null }) + event({ content: part }));
      return encoder.encode(events.join("") + event({}, "stop"));
    }
  }
}

oracleProperty<History, unknown>({
  id: "law-10-lossless-decoding",
  law: {
    statement:
      "For every well-formed successful response and every way to split its bytes into chunks, the SDK returns the values that were encoded, in the same order, with nothing dropped, repeated or rewritten. The chunks of ask, joined, equal the text deltas, joined, and so do the answer and the reasoning of research, each from its own deltas.",
    authority:
      "LAW-10, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-10; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "Does not generate integers beyond 2^53, duplicate keys, unpaired surrogates, a leading byte order mark, or an answer with no text, which is a failure (LAW-15).",
  },
  owns: ["../src/response.ts#readLines", "../src/response.ts#ndjsonRecords", "../src/ask.ts#answerChunks", "../src/ask.ts#textDelta", "../src/research.ts#readResult"],
  histories: {
    arbitrary: fc.record({
      format: fc.constantFrom(...formats),
      parts: fc.array(text, { maxLength: 10 }),
      nested: fc.json(),
      cuts: fc.array(fc.nat(2_000), { maxLength: 2_000, size: "small" }),
    }),
    runs: 600,
    fixedSeeds: [1],
    bases: 2,
    states: [...formats],
    constructed: [
      ...formats.map((format) => ({
        name: `${format}: tricky values, one byte per chunk`,
        enters: [format],
        build: (h: History) => ({ ...h, format, parts: [...tricky], cuts: Array.from({ length: 2_000 }, (_, i) => i) }),
      })),
    ],
  },
  // An answer needs some text.
  resolve: (h) =>
    (h.format === "ask" || h.format === "research") && h.parts.join("") === "" ? { ...h, parts: [...h.parts, "x"] } : h,
  model(history) {
    // Through JSON once, as any parser would see it: this turns -0 into 0.
    const rows = JSON.parse(JSON.stringify(rowsOf(history))) as unknown;
    switch (history.format) {
      case "json":
        return { data: rows };
      case "extract":
        return { objects: rows };
      case "records":
      case "jsonl":
        return rows;
      case "csv":
        return ["name", ...history.parts].join("\n");
      case "xlsx":
        return [...encode(history)];
      case "ask":
        return history.parts.join("");
      case "research":
        return { answer: history.parts.join(""), reasoning: history.parts.join("") };
    }
  },
  reached: ({ format }) => [format],
  async driver(history, observe) {
    const body = () => chunked(split(encode(history), history.cuts));
    const { fetch } = recordingFetch(() => new Response(body()));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    switch (history.format) {
      case "json":
        return observe("value", await dql(client, "q"));
      case "extract":
        return observe("value", await extract(client, "https://example.com"));
      case "records":
        return observe("value", await crawlDownload(client, "job"));
      case "jsonl":
        return observe("value", await drain(await dql(client, "q", { format: "jsonl" })));
      case "csv":
        return observe("value", await dql(client, "q", { format: "csv" }));
      case "xlsx":
        return observe("value", [...(await dql(client, "q", { format: "xlsx" }))]);
      case "ask":
        return observe("value", (await drain(ask(client, [{ role: "user", content: "q" }]))).join(""));
      case "research": {
        const { answer, reasoning } = await research(client, "q");
        return observe("value", { answer, reasoning });
      }
    }
  },
  check: (_plan, trace, expected) => differs("value", "lossless", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "a dropped framing look-alike",
      law: "lossless",
      history: { constructed: "ask: tricky values, one byte per chunk" },
      corrupt: (trace) => trace.map((entry) => ({ ...entry, value: String(entry.value).replace("data: ", "") })),
    },
  ],
});
