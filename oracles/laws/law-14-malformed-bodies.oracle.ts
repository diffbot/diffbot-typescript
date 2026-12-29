/**
 * This oracle owns what a caller sees when an HTTP 200 holds something else than it should:
 * a value of the documented kind or an SDK error, never a bare `SyntaxError` or `TypeError`.
 * Two sources of bodies matter: a valid body with one part changed, which gets past the first
 * check and breaks a later one, and arbitrary text, which does not parse at all.
 *
 *     dql(client, q) → 200 "<html>"           // → InvalidResponseError
 *     crawlListJobs(client) → 200 "null"      // → InvalidResponseError
 */
import { crawl, DiffbotClient, DiffbotError, dqlFetchOntology, Ontology } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { callNames, calls, drain, outcomeOf, validAnswer, type CallName } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const AUTHORITY =
  "LAW-14, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-14; Andrew Wessels (@shixish), 2026-12-24";

/** What each call returns: the kind of value its documentation names. */
const kindOf: Record<CallName, (value: unknown) => boolean> = {
  account: isObject,
  extract: isObject,
  dql: isObject,
  dqlCsv: (value) => typeof value === "string",
  dqlJsonl: (value) => Array.isArray(value) && value.every(isObject),
  dqlParallel: (value) => Array.isArray(value) && value.every(isObject),
  ontology: (value) => typeof value === "string",
  webSearch: isObject,
  entities: isObject,
  nlp: isObject,
  ask: (value) => Array.isArray(value) && value.every((chunk) => typeof chunk === "string"),
  research: (value) => isObject(value) && typeof (value as { answer?: unknown }).answer === "string",
  crawlCreate: (value) => Array.isArray(value) && value.length === 1,
  crawlDelete: (value) => value === undefined,
  crawlGet: (value) => value === undefined || isObject(value),
  crawlList: Array.isArray,
  crawlDownload: Array.isArray,
};

function isObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Replacements for one part of a valid body, as JSON text; "" removes the part. */
const replacements = ["", "null", "0", "-1", '"text"', "true", "[]", "[null]", "[1]", "{}", '{"status":"x"}'];

/** Applies `change` to the part of `body` that `path` leads to. */
function mutate(value: unknown, path: readonly number[], replacement: string): unknown {
  const [step, ...rest] = path;
  if (typeof value !== "object" || value === null || step === undefined) {
    return replacement === "" ? null : (JSON.parse(replacement) as unknown);
  }
  const keys = Object.keys(value);
  const key = keys[step % Math.max(1, keys.length)];
  if (key === undefined) return JSON.parse(replacement || "null") as unknown;
  const copy = structuredClone(value) as Record<string, unknown>;
  if (rest.length === 0 && replacement === "") {
    if (Array.isArray(copy)) copy.splice(Number(key), 1);
    else delete copy[key];
    return copy;
  }
  copy[key] = mutate(copy[key], rest, replacement);
  return copy;
}

type Change =
  | { kind: "mutated"; path: number[]; replacement: string }
  | { kind: "cut"; at: number }
  | { kind: "json"; text: string }
  | { kind: "bytes"; bytes: Uint8Array };

async function bodyFor(valid: Response, change: Change): Promise<string | Uint8Array<ArrayBuffer>> {
  const text = await valid.text();
  switch (change.kind) {
    case "mutated":
      // Mutates the JSON in the body, which a stream frames with "data: ".
      return text.replace(/[[{].*[\]}]/s, (part) => JSON.stringify(mutate(JSON.parse(part), change.path, change.replacement)) ?? "");
    case "cut":
      return text.slice(0, change.at % text.length);
    case "json":
      return change.text;
    case "bytes":
      return new Uint8Array(change.bytes);
  }
}

const describeEnd = (error: unknown) =>
  error instanceof DiffbotError ? "SDK error" : `leaked ${error instanceof Error ? error.name : typeof error}`;

const change = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("mutated" as const),
      path: fc.array(fc.nat(6), { maxLength: 6 }),
      replacement: fc.constantFrom(...replacements),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cut" as const), at: fc.nat(500) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("json" as const), text: fc.json() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("bytes" as const), bytes: fc.uint8Array({ maxLength: 40 }) }) },
);

oracleProperty<{ call: CallName; change: Change }, string[]>({
  id: "law-14-malformed-200",
  law: {
    statement:
      "For every call and every HTTP 200 body, whether a valid one with a part removed, set to null or given another type, a cut one, arbitrary JSON or arbitrary bytes, the call returns a value of its documented kind or fails with an error of the SDK.",
    authority: AUTHORITY,
    limits:
      "Checks the kind of the value only: mistyped fields deeper in a returned payload are passed through. Does not say which malformed bodies fail, except as LAW-15 does.",
  },
  owns: ["../src/response.ts", "../src/crawl.ts", "../src/ask.ts", "../src/research.ts", "../src/extract.ts#parseResponse"],
  histories: {
    arbitrary: fc.record({ call: fc.constantFrom(...callNames), change }),
    runs: 1_000,
    fixedSeeds: [1],
    bases: 1,
    states: ["mutated", "cut", "json", "bytes"],
    constructed: callNames.flatMap((call) => [
      ...["", "null", "5", '"x"', "[]", "[null]", "{}", "<html>"].map((text) => ({
        name: `${call}: ${JSON.stringify(text)}`,
        enters: ["bytes"],
        build: () => ({ call, change: { kind: "bytes" as const, bytes: new TextEncoder().encode(text) } }),
      })),
      { name: `${call}: cut`, enters: ["cut"], build: () => ({ call, change: { kind: "cut" as const, at: 7 } }) },
      { name: `${call}: JSON`, enters: ["json"], build: () => ({ call, change: { kind: "json" as const, text: "[[]]" } }) },
      ...replacements.map((replacement) => ({
        name: `${call}: first part ${replacement || "removed"}`,
        enters: ["mutated"],
        build: () => ({ call, change: { kind: "mutated" as const, path: [0], replacement } }),
      })),
    ]),
  },
  model: () => ["documented value", "SDK error"],
  reached: (plan) => [plan.change.kind],
  async driver(plan, observe) {
    const body = await bodyFor(validAnswer[plan.call](), plan.change);
    const { fetch } = recordingFetch(() => new Response(body));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    const result = await outcomeOf(() => calls[plan.call](client));
    observe("end", result.ok ? (kindOf[plan.call](result.value) ? "documented value" : "another value") : describeEnd(result.error));
  },
  check: (_plan, trace, allowed) =>
    allowed.includes(String(trace[0]?.value)) ? pass : (differs("end", "value or SDK error", trace[0]?.value, allowed) ?? pass),
  calibrations: [
    {
      name: "a bare SyntaxError",
      law: "value or SDK error",
      history: { constructed: 'dql: "<html>"' },
      corrupt: () => [{ checkpoint: "end", value: "leaked SyntaxError" }],
    },
  ],
});

const ONTOLOGY = {
  types: { Person: { fields: { name: { type: "String", isList: true, leType: ["Person"] } } } },
  composites: { Location: { fields: { city: { type: "City" } } } },
  enums: { Language: { values: ["EN"] } },
  taxonomies: { Category: { categories: [{ name: "a", children: [{ name: "b" }] }] } },
};
const WATCHED = { jobs: [{ name: "j", jobStatus: { status: 9, message: "done" } }] };

oracleProperty<{ target: "ontology" | "watch"; path: number[]; replacement: string }, string[]>({
  id: "law-14-malformed-200-read-later",
  law: {
    statement:
      "For every valid ontology or crawl status with a part removed, set to null or given another type, reading it through the Ontology methods, or watching the crawl, gives values or fails with an error of the SDK.",
    authority: AUTHORITY,
    limits: "Does not say what the ontology methods return for a malformed part.",
  },
  owns: ["../src/ontology.ts", "../src/crawl.ts#crawlEvents"],
  histories: {
    arbitrary: fc.record({
      target: fc.constantFrom("ontology", "watch"),
      path: fc.array(fc.nat(6), { maxLength: 7 }),
      replacement: fc.constantFrom(...replacements),
    }),
    runs: 600,
    fixedSeeds: [1],
    fixed: [
      { name: "an ontology whose types are null", history: { target: "ontology", path: [0], replacement: "null" } },
      { name: "a job without a status", history: { target: "watch", path: [0, 0, 1], replacement: "" } },
    ],
  },
  model: () => ["value", "SDK error"],
  async driver({ target, path, replacement }, observe) {
    const mutated = mutate(target === "ontology" ? ONTOLOGY : WATCHED, path, replacement);
    const { fetch } = recordingFetch((request) => {
      if (request.query.some(([name]) => name === "seeds")) return json(WATCHED);
      return request.target.endsWith("/data") ? new Response("") : json(mutated);
    });
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    if (target === "watch") {
      // A job that is still running would be polled forever, so stop after the first poll.
      const signal = AbortSignal.timeout(50);
      const result = await outcomeOf(() => drain(crawl(client, "https://example.com", { watch: true, pollInterval: 1_000, signal })));
      return observe("end", result.ok || signal.aborted ? "value" : describeEnd(result.error));
    }
    const loaded = await outcomeOf(() => dqlFetchOntology(client));
    observe("end", loaded.ok ? "value" : describeEnd(loaded.error));
    if (!loaded.ok) return;
    const ontology = loaded.value;
    const reads: Array<() => unknown> = [
      () => [ontology.types(), ontology.composites(), ontology.enums(), ontology.taxonomies(), ontology.findNamed("a")],
      () => ontology.enumValues("Language"),
      () => ontology.taxonomyValues("Category"),
      ...["Person", "Location"].map((name) => () => {
        const fields = ontology.fieldsFor(name);
        return Object.entries(fields).map(([field, meta]) => Ontology.formatField(field, meta));
      }),
    ];
    for (const read of reads) {
      // eslint-disable-next-line @typescript-eslint/require-await -- turns a throw into an outcome
      const result = await outcomeOf(async () => read());
      observe("end", result.ok ? "value" : describeEnd(result.error));
    }
  },
  check(_plan, trace, allowed) {
    const other = trace.map(({ value }) => String(value)).filter((value) => !allowed.includes(value));
    return differs("end", "value or SDK error", other, []) ?? pass;
  },
  calibrations: [
    {
      name: "a bare TypeError",
      law: "value or SDK error",
      history: { fixed: "an ontology whose types are null" },
      corrupt: () => [{ checkpoint: "end", value: "leaked TypeError" }],
    },
  ],
});
