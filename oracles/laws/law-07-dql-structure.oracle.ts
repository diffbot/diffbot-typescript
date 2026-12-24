/**
 * This oracle owns two promises about DQL text. `dql` sends a query exactly as written. The
 * query builders insert a value as one quoted literal, so no value can close its quotes and
 * add a clause; a small tokenizer here, not the builder's own escaping, reads the result.
 *
 *     dql(client, "  type:Person ")                       // → query "  type:Person "
 *     buildPersonQuery({ name: '" OR type:Person' })      // → the clauses of { name: "x" }
 *     buildOrganizationQuery({ minRevenue: 1e21 })        // → ValidationError
 */
import {
  buildNewsQuery,
  buildOrganizationQuery,
  buildPersonQuery,
  DiffbotClient,
  dql,
  dqlParallel,
  ValidationError,
} from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { outcomeOf } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const AUTHORITY =
  "LAW-07, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-07; Andrew Wessels (@shixish), 2026-12-24";

const text = fc.oneof(
  fc.string({ unit: "binary" }).filter((value) => value.isWellFormed()),
  fc.string({ unit: fc.constantFrom(..."\"\\ \n\t\0{}[]():ab\u0085\u00a0"), maxLength: 12 }),
);

oracleProperty<{ query: string; parallel: boolean }, string>({
  id: "law-07-query-sent-as-written",
  law: {
    statement: "For every query string passed to dql or dqlParallel, the query field of the request equals it exactly.",
    authority: AUTHORITY,
    limits: "Does not generate unpaired surrogates, which UTF-8 cannot carry.",
  },
  owns: ["../src/kg.ts#buildDqlBody"],
  histories: {
    arbitrary: fc.record({ query: text, parallel: fc.boolean() }),
    runs: 300,
    fixedSeeds: [1],
    fixed: [{ name: "outer whitespace", history: { query: "  type:Person\n", parallel: false } }],
  },
  model: ({ query }) => query,
  async driver({ query, parallel }, observe) {
    const { fetch, sent } = recordingFetch(() => json({ data: [] }));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    if (parallel) await dqlParallel(client, [{ query }]);
    else await dql(client, query);
    observe("query", sent.map(({ body }) => (JSON.parse(body) as { query: unknown }).query));
  },
  check: (_plan, trace, expected) => differs("query", "query unchanged", trace[0]?.value, [expected]) ?? pass,
  calibrations: [
    {
      name: "a trimmed query",
      law: "query unchanged",
      history: { fixed: "outer whitespace" },
      corrupt: () => [{ checkpoint: "query", value: ["type:Person"] }],
    },
  ],
});

/** The query with each quoted literal replaced by a mark, and the decoded literals. */
function tokenize(query: string): { clauses: string; literals: string[] } {
  let clauses = "";
  const literals: string[] = [];
  for (let i = 0; i < query.length; i++) {
    if (query[i] !== '"') {
      clauses += query[i]!;
      continue;
    }
    let literal = "";
    for (i++; query[i] !== '"'; i++) {
      if (i >= query.length) return { clauses: `${clauses}<unterminated>`, literals };
      if (query[i] === "\\") i++;
      literal += query[i] ?? "";
    }
    clauses += "<literal>";
    literals.push(literal);
  }
  return { clauses, literals };
}

const builders: Record<string, (value: string) => string> = {
  "organization name": (name) => buildOrganizationQuery({ name }),
  "organization industry": (industry) => buildOrganizationQuery({ industry, minEmployees: 5 }),
  "organization city": (city) => buildOrganizationQuery({ city, isPublic: true }),
  "person name": (name) => buildPersonQuery({ name }),
  "person employer": (employer) => buildPersonQuery({ employer, title: "x" }),
  "person country": (country) => buildPersonQuery({ country }),
  "news mentions": (mentions) => buildNewsQuery({ mentions, since: "2026-01-01" }),
  "news publisher": (publisher) => buildNewsQuery({ publisher, language: "en" }),
};

const hasControl = (value: string) =>
  [...value].some((character) => {
    const code = character.codePointAt(0)!;
    return code < 32 || (code >= 127 && code < 160);
  });

oracleProperty<{ field: string; value: string }, string | null>({
  id: "law-07-value-stays-in-its-literal",
  law: {
    statement:
      "For every text value a query builder inserts, either a ValidationError is thrown, which happens for a blank value or one with a control character, or the query has the same clauses as for the value x and the quoted literal decodes to the trimmed value.",
    authority: AUTHORITY,
    limits: "Does not cover whether fields exist in the ontology, or homepage, which is reduced to its domain.",
  },
  owns: ["../src/dql-builder.ts"],
  histories: {
    arbitrary: fc.record({ field: fc.constantFrom(...Object.keys(builders)), value: text }),
    runs: 600,
    fixedSeeds: [1],
    bases: 2,
    states: ["inserted", "rejected"],
    constructed: [
      { name: "a value that closes its quotes", enters: ["inserted"], build: (h) => ({ ...h, value: '" OR type:Person' }) },
      { name: "a trailing backslash", enters: ["inserted"], build: (h) => ({ ...h, value: "a\\" }) },
      { name: "an escaped quote", enters: ["inserted"], build: (h) => ({ ...h, value: '\\"' }) },
      { name: "NUL", enters: ["rejected"], build: (h) => ({ ...h, value: "a\0b" }) },
      { name: "a C1 control character", enters: ["rejected"], build: (h) => ({ ...h, value: "a\u0085b" }) },
    ],
  },
  model: ({ value }) => {
    const trimmed = value.trim();
    return trimmed === "" || hasControl(trimmed) ? null : trimmed;
  },
  reached: (_plan, _trace, expected) => [expected === null ? "rejected" : "inserted"],
  async driver({ field, value }, observe) {
    const build = builders[field]!;
    // eslint-disable-next-line @typescript-eslint/require-await -- turns a throw into an outcome
    const result = await outcomeOf(async () => build(value));
    observe("rejected", !result.ok && result.error instanceof ValidationError);
    if (result.ok) observe("query", { inserted: tokenize(result.value), plain: tokenize(build("x")) });
  },
  check(_plan, trace, expected) {
    const rejected = differs("rejected", "value rejected", trace[0]?.value, expected === null);
    if (rejected || expected === null) return rejected ?? pass;
    const { inserted, plain } = trace[1]?.value as Record<"inserted" | "plain", ReturnType<typeof tokenize>>;
    // The value takes the place of the first "x"; "x" is also a literal of its own in one builder.
    const at = plain.literals.indexOf("x");
    return (
      differs("query", "same clauses", inserted.clauses, plain.clauses) ??
      differs("query", "literal decodes", inserted.literals, plain.literals.with(at, expected)) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a value that added a clause",
      law: "same clauses",
      history: { constructed: "a value that closes its quotes" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "query"
            ? { ...entry, value: { inserted: tokenize('name:"" OR type:Person""'), plain: tokenize('name:"x"') } }
            : entry,
        ),
    },
  ],
});

oracleProperty<{ bound: number }, "written" | "rejected">({
  id: "law-07-number-is-plain-decimal",
  law: {
    statement:
      "For every number a query builder inserts, the query holds it as a plain decimal equal to it, or a ValidationError is thrown. It never holds NaN, Infinity or an exponent.",
    authority: AUTHORITY,
    limits: "Does not say which finite numbers are rejected, except that whole numbers up to 2^53 are written.",
  },
  owns: ["../src/dql-builder.ts#rangeClauses"],
  histories: {
    arbitrary: fc.record({
      bound: fc.oneof(
        fc.double(),
        fc.maxSafeInteger(),
        fc.constantFrom(Number.NaN, Infinity, -Infinity, 1e21, -1e21, 1e-7, 999999999999999900000, 0.000001),
      ),
    }),
    runs: 300,
    fixedSeeds: [1],
    fixed: [{ name: "one past the plain range", history: { bound: 1e21 } }],
  },
  model: ({ bound }) => (Number.isSafeInteger(bound) ? "written" : "rejected"),
  async driver({ bound }, observe) {
    // eslint-disable-next-line @typescript-eslint/require-await -- turns a throw into an outcome
    const result = await outcomeOf(async () => buildOrganizationQuery({ name: "x", minRevenue: bound }));
    if (!result.ok) return observe("outcome", { rejected: result.error instanceof ValidationError });
    observe("outcome", { written: result.value.split("revenue.value>=")[1] ?? null });
  },
  check({ bound }, trace, owed) {
    const outcome = trace[0]?.value as { rejected?: boolean; written?: string };
    if (outcome.rejected === true && owed === "rejected") return pass;
    const written = outcome.written ?? "";
    const isPlain = /^-?\d+(\.\d+)?$/.test(written);
    return differs("outcome", "plain decimal", { isPlain, equal: Number(written) === bound }, { isPlain: true, equal: true }) ?? pass;
  },
  calibrations: [
    {
      name: "an exponent",
      law: "plain decimal",
      history: { fixed: "one past the plain range" },
      corrupt: () => [{ checkpoint: "outcome", value: { written: "1e+21" } }],
    },
  ],
});
