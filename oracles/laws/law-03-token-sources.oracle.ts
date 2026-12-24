/**
 * This oracle owns the order of the token sources and the rule that no token means no
 * request. Every combination runs, since the interesting ones are pairs: a blank argument
 * over a real variable, or a broken credentials file under one.
 *
 *     resolveToken("  ", { DIFFBOT_API_TOKEN: "a" })   // → "a"
 *     new DiffbotClient({ token: "" })                 // → ValidationError, nothing sent
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { account, DiffbotClient, resolveTokenFromEnv, ValidationError } from "@diffbot/typescript";
import { authConfig, resolveToken } from "@diffbot/typescript/node";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { afterAll } from "vitest";
import { outcomeOf } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const NAME = "DIFFBOT_API_TOKEN";
const BLANK = " \t\r\n\v\f";
const entries = ["node", "core"] as const;
const sources = ["absent", "blank", "value"] as const;
const argumentStates = [...sources, "control"] as const;
const files = ["missing", "directory", "not UTF-8", "no match", "blank value", "value"] as const;

interface Combination {
  /** The resolver of an entry point, or the client constructor, whose only source is the argument. */
  entry: (typeof entries)[number] | "client";
  argument: (typeof argumentStates)[number];
  env: (typeof sources)[number];
  processEnv: (typeof sources)[number];
  file: (typeof files)[number];
}

const combinations: Combination[] = [
  ...entries.flatMap((entry) =>
    argumentStates.flatMap((argument) =>
      sources.flatMap((env) =>
        sources.flatMap((processEnv) => files.map((file) => ({ entry, argument, env, processEnv, file }))),
      ),
    ),
  ),
  ...argumentStates.map((argument) => ({
    entry: "client" as const,
    argument,
    env: "value" as const,
    processEnv: "value" as const,
    file: "value" as const,
  })),
];

/** The text of a source. A value has whitespace around it, which must be trimmed. */
const textOf = (source: string, state: string): string | undefined =>
  state === "absent" ? undefined : state === "blank" ? BLANK : state === "control" ? "arg\u0001token" : ` ${source}-token\t`;

const root = mkdtempSync(join(tmpdir(), "diffbot-law-03-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SECRET = "file-secret";
const paths = Object.fromEntries(files.map((file) => [file, join(root, file.replaceAll(" ", "-"))])) as Record<
  (typeof files)[number],
  string
>;
mkdirSync(paths.directory);
writeFileSync(paths["not UTF-8"], Buffer.concat([Buffer.from(`${NAME}=${SECRET}`), Buffer.from([0xc3, 0x28, 0x0a])]));
writeFileSync(paths["no match"], `# ${SECRET}\nOTHER=${SECRET}\n`);
writeFileSync(paths["blank value"], `${NAME}=  \t\n`);
writeFileSync(paths.value, `# comment\nOTHER=x\r\n${NAME}= file-token \r\n`);

oracleProperty({
  id: "law-03-token-source-order",
  law: {
    statement:
      "For every combination of an argument, an env object, process.env and a credentials file, the token sent is the first non-blank one in that order, trimmed. If there is none, or it holds a control character, the call is rejected with a ValidationError before any request, and no error shows the value or the file's content.",
    authority:
      "LAW-03, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-03; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "The core entry point has no file source. Does not cover DIFFBOT_TOKEN, which this SDK does not read, whitespace beyond space, tab, CR, LF, VT and FF, quoted values in the file, or a file without read permission (a root user can read it).",
  },
  owns: ["../src/auth.ts", "../src/node/auth.ts", "../src/client.ts#checkToken"],
  histories: { enumerated: combinations, states: ["sent", "rejected"] },
  label: (c) => `${c.entry}: argument ${c.argument}, env ${c.env}, process.env ${c.processEnv}, file ${c.file}`,
  model({ entry, argument, env, processEnv, file }) {
    const order = [
      ["argument", argument],
      ["env", entry === "client" ? "absent" : env],
      ["process", entry === "client" ? "absent" : processEnv],
      ["file", entry === "node" && file === "value" ? "value" : "absent"],
    ] as const;
    const first = order.find(([, state]) => state === "value" || state === "control");
    return first && first[1] === "value" ? { sent: [`${first[0]}-token`], rejected: false } : { sent: [], rejected: true };
  },
  reached: (_plan, _trace, expected) => [expected.rejected ? "rejected" : "sent"],
  async driver({ entry, argument, env, processEnv, file }, observe) {
    const before = { path: authConfig.credentialsPath, env: process.env[NAME] };
    const fromProcess = textOf("process", processEnv);
    const { fetch, sent } = recordingFetch(() => json({}));
    try {
      authConfig.credentialsPath = paths[file];
      if (fromProcess === undefined) delete process.env[NAME];
      else process.env[NAME] = fromProcess;
      const fromEnv = textOf("env", env);
      const envObject = fromEnv === undefined ? {} : { [NAME]: fromEnv };
      const fromArgument = textOf("argument", argument);
      const resolve = entry === "node" ? resolveToken : resolveTokenFromEnv;
      const token = () => (entry === "client" ? (fromArgument as string) : resolve(fromArgument, envObject));
      const result = await outcomeOf(() =>
        // eslint-disable-next-line @typescript-eslint/require-await -- also catches a synchronous throw
        (async () => account(new DiffbotClient({ token: token(), fetch })))(),
      );
      observe("sent", sent.flatMap(({ query }) => query.filter(([key]) => key === "token").map(([, value]) => value)));
      observe("rejected", !result.ok && result.error instanceof ValidationError);
      const text = result.ok ? "" : inspect(result.error);
      observe("shown", [SECRET, "arg\u0001token", "arg\\x01token"].filter((secret) => text.includes(secret)));
    } finally {
      authConfig.credentialsPath = before.path;
      if (before.env === undefined) delete process.env[NAME];
      else process.env[NAME] = before.env;
    }
  },
  check(_plan, trace, expected) {
    const seen = Object.fromEntries(trace.map(({ checkpoint, value }) => [checkpoint, value]));
    return (
      differs("sent", "source order", seen.sent, expected.sent) ??
      differs("rejected", "no token, no request", seen.rejected, expected.rejected) ??
      differs("shown", "value not echoed", seen.shown, []) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a lower source wins",
      history: { enumerated: "node: argument value, env value, process.env value, file value" },
      law: "source order",
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "sent" ? { ...entry, value: ["other-token"] } : entry)),
    },
  ],
});
