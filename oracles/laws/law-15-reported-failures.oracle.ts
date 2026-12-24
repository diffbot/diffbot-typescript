/**
 * This oracle owns the difference between "nothing found" and "it failed", which can look
 * alike on HTTP 200. Each call has an empty but valid answer, which must succeed, and failed
 * twins of it, which must not. Delete is the sharpest case: it returns nothing either way.
 *
 *     crawlListJobs → {"jobs":[]}               // → []
 *     crawlListJobs → {"errorCode":500}         // → APIError
 *     ask → "Par", then an error event          // → yields "Par", then throws
 */
import { ask, DiffbotClient, DiffbotError } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { callNames, calls, outcomeOf, type CallName } from "../support/calls.js";
import { delta, recordingFetch } from "../support/transport.js";

const AUTHORITY =
  "LAW-15, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-15; Andrew Wessels (@shixish), 2026-12-24";

/** A valid answer with nothing in it, and what the call returns for it. An answer of `ask` is never empty. */
const empties: Partial<Record<CallName, { body: string; value: unknown }>> = {
  account: { body: '{"usage":[]}', value: { usage: [] } },
  extract: { body: '{"objects":[]}', value: { objects: [] } },
  dql: { body: '{"hits":0,"data":[]}', value: { hits: 0, data: [] } },
  dqlCsv: { body: "", value: "" },
  dqlJsonl: { body: "", value: [] },
  dqlParallel: { body: '{"hits":0,"data":[]}', value: [{ hits: 0, data: [] }] },
  webSearch: { body: '{"search_results":[]}', value: { search_results: [] } },
  entities: { body: '[{"entities":[]}]', value: { entities: [] } },
  nlp: { body: '[{"summary":""}]', value: { summary: "" } },
  crawlDelete: { body: '{"response":"Successfully deleted job."}', value: null },
  crawlGet: { body: '{"jobs":[]}', value: null },
  crawlList: { body: '{"jobs":[]}', value: [] },
  crawlDownload: { body: "[]", value: [] },
};

/** Calls that return a job or a list of jobs, and so promise a list in the body. */
const needJobs: readonly CallName[] = ["crawlCreate", "crawlGet", "crawlList"];

type Kind = "valid" | "errorCode 0" | "errorCode" | "no list";
interface History {
  call: CallName;
  kind: Kind;
  code: number;
  codeAsText: boolean;
  message: string;
}

oracleProperty<History, "succeeds" | "fails">({
  id: "law-15-failure-on-http-200",
  law: {
    statement:
      "For every call, an empty but valid HTTP 200 answer succeeds with an empty result, and the same answer with a non-zero errorCode, or without the jobs list the call reads, fails with an error of the SDK.",
    authority: AUTHORITY,
    limits:
      "Calls that return the raw payload need to fail only on a reported error, so a missing data or search_results list is not generated for them. A job that does not exist is a documented empty result.",
  },
  owns: ["../src/response.ts", "../src/crawl.ts", "../src/extract.ts#parseResponse"],
  histories: {
    arbitrary: fc.record({
      call: fc.constantFrom(...callNames),
      kind: fc.constantFrom("valid", "errorCode 0", "errorCode", "no list"),
      code: fc.integer({ min: 1, max: 999 }),
      codeAsText: fc.boolean(),
      message: fc.string(),
    }),
    runs: 500,
    fixedSeeds: [1],
    bases: 2,
    states: ["succeeds", "fails"],
    constructed: callNames.flatMap((call) => [
      ...(call in empties
        ? [{ name: `${call}: valid and empty`, enters: ["succeeds"], build: (h: History) => ({ ...h, call, kind: "valid" as const }) }]
        : []),
      { name: `${call}: errorCode`, enters: ["fails"], build: (h: History) => ({ ...h, call, kind: "errorCode" as const }) },
      ...(needJobs.includes(call)
        ? [{ name: `${call}: no list`, enters: ["fails"], build: (h: History) => ({ ...h, call, kind: "no list" as const }) }]
        : []),
    ]),
  },
  // Pairs that make no sense become the failure they are closest to.
  resolve(h) {
    const empty = empties[h.call];
    if (h.kind === "no list" && !needJobs.includes(h.call)) return { ...h, kind: "errorCode" };
    if (!empty && h.kind !== "no list") return { ...h, kind: "errorCode" };
    return h.kind === "errorCode 0" && !empty?.body.startsWith("{") ? { ...h, kind: "valid" } : h;
  },
  model: ({ kind }) => (kind === "valid" || kind === "errorCode 0" ? "succeeds" : "fails"),
  reached: (_plan, _trace, expected) => [expected],
  async driver({ call, kind, code, codeAsText, message }, observe) {
    const errorCode = codeAsText ? code.toString() : code;
    const bodies: Record<Kind, () => string> = {
      valid: () => empties[call]!.body,
      "errorCode 0": () => JSON.stringify({ errorCode: 0, ...(JSON.parse(empties[call]!.body) as object) }),
      errorCode: () => JSON.stringify({ errorCode, error: message }),
      "no list": () => JSON.stringify({ response: message }),
    };
    const { fetch } = recordingFetch(() => new Response(bodies[kind]()));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    const result = await outcomeOf(() => calls[call](client));
    observe("ends", result.ok ? "succeeds" : result.error instanceof DiffbotError ? "fails" : "fails otherwise");
    if (result.ok) observe("value", result.value ?? null);
  },
  check({ call, kind }, trace, expected) {
    const ends = differs("ends", "failure is not success", trace[0]?.value, expected);
    if (ends || kind !== "valid") return ends ?? pass;
    return differs("value", "empty is a success", trace[1]?.value, empties[call]!.value) ?? pass;
  },
  calibrations: [
    {
      name: "a failed delete that looks done",
      law: "failure is not success",
      history: { constructed: "crawlDelete: errorCode" },
      corrupt: () => [
        { checkpoint: "ends", value: "succeeds" },
        { checkpoint: "value", value: null },
      ],
    },
  ],
});

/** The shapes in which a chat completion stream reports an error. */
const errorEvents: Record<string, (message: string) => string> = {
  "error object": (message) => `data: ${JSON.stringify({ error: { message, code: 500 } })}\n\n`,
  "error text": (message) => `data: ${JSON.stringify({ error: message })}\n\n`,
  errorCode: (message) => `data: ${JSON.stringify({ errorCode: 500, message })}\n\n`,
  "named event": (message) => `event: error\ndata: ${JSON.stringify({ message })}\n\n`,
  "named event, not JSON": () => "event: error\ndata: overloaded\n\n",
};

interface StreamHistory {
  before: string[];
  end: string;
  after: string[];
}

const word = fc.string({ unit: fc.constantFrom(..."ab c\nerror{}"), minLength: 1, maxLength: 8 });

oracleProperty<StreamHistory, { text: string[]; fails: boolean }>({
  id: "law-15-failure-in-a-stream",
  law: {
    statement:
      "For every answer stream, the text before a reported error, a cut or the end is yielded; then ask fails if the stream reported an error, was cut inside an event, or ended with no text, and otherwise ends normally.",
    authority: AUTHORITY,
    limits: "Text already yielded cannot be recalled. A stream cut exactly between two events looks complete, so it is not generated as a cut.",
  },
  owns: ["../src/ask.ts#answerChunks", "../src/ask.ts#isErrorEvent"],
  histories: {
    arbitrary: fc.record({
      before: fc.array(word, { maxLength: 4 }),
      end: fc.constantFrom("complete", "complete, no [DONE]", "cut", ...Object.keys(errorEvents)),
      after: fc.array(word, { maxLength: 2 }),
    }),
    runs: 400,
    fixedSeeds: [1],
    bases: 2,
    states: ["complete", "no answer", "failed after text"],
    constructed: [
      { name: "a complete answer", enters: ["complete"], build: (h) => ({ ...h, before: ["a"], end: "complete" }) },
      { name: "no answer", enters: ["no answer"], build: () => ({ before: [], end: "complete", after: [] }) },
      ...["cut", ...Object.keys(errorEvents)].map((end) => ({
        name: `text, then ${end}`,
        enters: ["failed after text"],
        build: (h: StreamHistory) => ({ ...h, before: ["a", "b"], end }),
      })),
    ],
  },
  model: ({ before, end }) => ({ text: before, fails: !end.startsWith("complete") || before.length === 0 }),
  reached: ({ before, end }) =>
    before.length === 0 ? (end.startsWith("complete") ? ["no answer"] : []) : [end.startsWith("complete") ? "complete" : "failed after text"],
  async driver({ before, end, after }, observe) {
    const event = errorEvents[end];
    const tail =
      end === "complete"
        ? "data: [DONE]\n\n"
        : end === "cut"
          ? delta("lost").slice(0, 25)
          : event
            ? event("overloaded") + after.map(delta).join("")
            : "";
    const { fetch } = recordingFetch(() => new Response(before.map(delta).join("") + tail));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    const text: string[] = [];
    const result = await outcomeOf(async () => {
      for await (const chunk of ask(client, [{ role: "user", content: "q" }])) text.push(chunk);
    });
    observe("text", text);
    observe("fails", !result.ok && result.error instanceof DiffbotError);
    observe("ends normally", result.ok);
  },
  check: (_plan, trace, { text, fails }) =>
    differs("text", "text before the end", trace[0]?.value, text) ??
    differs("fails", "failure is not success", trace[1]?.value, fails) ??
    differs("ends normally", "failure is not success", trace[2]?.value, !fails) ??
    pass,
  calibrations: [
    {
      name: "partial text as if complete",
      law: "failure is not success",
      history: { constructed: "text, then error object" },
      corrupt: () => [
        { checkpoint: "text", value: ["a", "b"] },
        { checkpoint: "fails", value: false },
        { checkpoint: "ends normally", value: true },
      ],
    },
  ],
});
