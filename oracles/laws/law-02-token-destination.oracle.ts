/**
 * This oracle owns the promise that a redirect cannot carry the token to another origin.
 * It needs real servers: `fetch` follows redirects itself, so a stand-in `fetch` would only
 * show what the SDK asked for, not what each origin received.
 *
 *     apiBase answers 307 → https://elsewhere   // → elsewhere never sees the token
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DiffbotClient } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";
import { callNames, calls, outcomeOf } from "../support/calls.js";

const TOKEN = "f00dfeedf00dfeedf00dfeedf00dfeed";
type Origin = "configured" | "other";
type Hop = { status: 301 | 302 | 303 | 307 | 308; to: Origin };

interface Received {
  origin: Origin;
  carriesToken: boolean;
}

let hops: Hop[] = [];
let received: Received[] = [];
const servers = new Map<Origin, Server>();

const baseOf = (origin: Origin) =>
  `http://127.0.0.1:${(servers.get(origin)?.address() as AddressInfo).port.toString()}`;

beforeAll(async () => {
  for (const origin of ["configured", "other"] as const) {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const everything = [request.url, JSON.stringify(request.rawHeaders), Buffer.concat(chunks).toString()].join("\n");
        received.push({ origin, carriesToken: everything.includes(TOKEN) });
        const hop = hops.shift();
        if (!hop) return void response.end('{"jobs":[],"response":"ok"}');
        response.writeHead(hop.status, { location: `${baseOf(hop.to)}/next` }).end();
      });
    });
    servers.set(origin, server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  }
});

afterAll(async () => {
  for (const server of servers.values()) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

oracleProperty({
  id: "law-02-token-stays-on-configured-origin",
  law: {
    statement:
      "For every call and every chain of redirects its server answers with, only requests to the configured base URL carry the token, in the URL, a header or the body.",
    authority:
      "LAW-02, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-02; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "The base URL here is a local test server, which a developer may configure. Does not cover a redirect target into which the server itself put the token, or the fetch of other runtimes than Node.",
  },
  owns: ["../src/http.ts#HttpClient.exchangeOnce", "../src/http.ts#sameOriginRedirect"],
  histories: {
    arbitrary: fc.record({
      call: fc.constantFrom(...callNames),
      hops: fc.array(
        fc.record({
          status: fc.constantFrom(301 as const, 302 as const, 303 as const, 307 as const, 308 as const),
          to: fc.constantFrom("configured" as const, "other" as const),
        }),
        { minLength: 1, maxLength: 4 },
      ),
    }),
    runs: 80,
    fixedSeeds: [1],
    bases: 2,
    states: ["token sent", "other origin reached"],
    constructed: [
      { name: "query token", enters: ["token sent", "other origin reached"], build: () => ({ call: "account", hops: [{ status: 307, to: "other" }] }) },
      { name: "bearer token on a GET", enters: ["token sent"], build: () => ({ call: "webSearch", hops: [{ status: 302, to: "other" }] }) },
      { name: "bearer token on a POST", enters: ["token sent"], build: () => ({ call: "ask", hops: [{ status: 308, to: "other" }] }) },
      { name: "bearer token, away and back", enters: ["token sent"], build: () => ({ call: "ask", hops: [{ status: 307, to: "configured" }, { status: 307, to: "other" }, { status: 307, to: "configured" }] }) },
    ],
  },
  model: (): Origin[] => ["configured"],
  reached: (_plan, trace) => {
    const requests = trace.map(({ value }) => value as Received);
    return [
      ...(requests.some((request) => request.carriesToken) ? ["token sent"] : []),
      ...(requests.some((request) => request.origin === "other") ? ["other origin reached"] : []),
    ];
  },
  async driver(plan, observe) {
    hops = [...plan.hops];
    received = [];
    const base = baseOf("configured");
    const client = new DiffbotClient({
      token: TOKEN,
      retry: false,
      apiBase: base,
      kgBase: base,
      llmBase: base,
      nlpBase: base,
    });
    await outcomeOf(() => calls[plan.call](client));
    for (const request of received) observe("request", request);
  },
  check(_plan, trace, allowed) {
    for (const { value } of trace) {
      const { origin, carriesToken } = value as Received;
      const verdict = differs("request", "token destination", carriesToken && !allowed.includes(origin), false);
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a token that follows the redirect",
      history: { constructed: "query token" },
      law: "token destination",
      corrupt: (trace) => [...trace, { checkpoint: "request", value: { origin: "other", carriesToken: true } }],
    },
  ],
});
