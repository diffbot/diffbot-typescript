/**
 * This oracle owns which strings count as a page URL and what is sent for them, at the
 * three places that take one: the page of `extract`, the seeds of a crawl and its webhook.
 * A string is built from parts, so the model knows from the parts alone whether it is valid
 * and never parses a URL. The traps are strings that only look as if they had a scheme.
 *
 *     extract(client, " HTTPS://a.com ")   // → sends "https://a.com"
 *     extract(client, "a.com:8080/x")      // → sends "https://a.com:8080/x"
 *     extract(client, "httpx://a.com")     // → ValidationError, nothing sent
 */
import { crawl, DiffbotClient, extract, ValidationError } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { outcomeOf } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const hosts = ["a.com", "httpbin.org", "https.example.org", "www.b-c.co.uk", "8.8.8.8", "[2606:4700::1111]", "bücher.example"];
const tails = ["", "/", "/get", "/?r=https://b.com", "?q=1&u=http://x.y/z", "#top", "/a@b/c:d", "/%20x?y=%0A", "/a?b=\\c"];
const outer = ["", " ", "\t\n ", "\r\n"];

/** Each makes a valid URL invalid. `{}` stands for the valid host and tail. */
const faults: Record<string, (host: string, tail: string) => string> = {
  "file scheme": (host, tail) => `file://${host}${tail}`,
  "httpx scheme": (host, tail) => `httpx://${host}${tail}`,
  "ftp scheme": (host, tail) => `FTP://${host}${tail}`,
  mailto: (host) => `mailto:me@${host}`,
  javascript: () => "javascript:alert(1)",
  "scheme without slashes": (host, tail) => `https:${host}${tail}`,
  "scheme with one slash": (host, tail) => `https:/${host}${tail}`,
  "user and password": (host, tail) => `https://user:pass@${host}${tail}`,
  "user without scheme": (host, tail) => `user@${host}${tail}`,
  "user and numeric password without scheme": (host, tail) => `user:80@${host}${tail}`,
  "empty user": (host, tail) => `https://@${host}${tail}`,
  "no host": () => "https://",
  "no host before a path": (_host, tail) => `https:///x${tail}`,
  "no host before a query": () => "https://?q=a.com",
  "unclosed IPv6": () => "https://[::1",
  "bad IPv4": (_host, tail) => `https://999.999.999.999${tail}`,
  "port too large": (host, tail) => `https://${host}:65536${tail}`,
  "port not a number": (host, tail) => `https://${host}:8o${tail}`,
  "port too large, no scheme": (host) => `${host}:99999`,
  "control character": (host) => `https://${host}/a\u0001b`,
  "C1 control character": (host) => `https://${host}/a\u0085b`,
  "tab in the host": (host, tail) => `https://a\tb${host}${tail}`,
  "line break in the path": (host) => `https://${host}/a\nb`,
  "space in the path": (host) => `https://${host}/a b`,
  empty: () => "",
};
const NONE = "none";
/** Not faults among seeds, where whitespace separates one URL from the next. */
const notInSeeds = ["tab in the host", "line break in the path", "space in the path", "empty"];
const faultNames = Object.keys(faults);

interface UrlParts {
  scheme: string;
  host: string;
  port: string;
  tail: string;
  before: string;
  after: string;
  fault: string;
}
interface History {
  input: "page" | "seeds" | "webhook";
  urls: UrlParts[];
}

const url = fc.record({
  scheme: fc.constantFrom("", "http://", "https://", "HTTPS://", "Http://"),
  host: fc.constantFrom(...hosts),
  port: fc.constantFrom("", ":80", ":8080", ":65535"),
  tail: fc.constantFrom(...tails),
  before: fc.constantFrom(...outer),
  after: fc.constantFrom(...outer),
  fault: fc.oneof({ weight: 2, arbitrary: fc.constant(NONE) }, fc.constantFrom(...faultNames)),
});

oracleProperty<History, string | null>({
  id: "law-04-page-url-valid-or-rejected",
  law: {
    statement:
      "For every string given as a page URL, crawl seed or crawl webhook, either a ValidationError is thrown and nothing is sent, or the string is an http(s) URL with a valid host and port and no user, password, whitespace or control character, and it is sent changed only by trimming, lower-casing the scheme and adding https:// where there is no scheme.",
    authority:
      "LAW-04, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-04; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "No length limit is promised, nor that the page exists. Whitespace separates crawl seeds, so whitespace inside one is not generated as a fault there. Uses public hosts only; other hosts are LAW-05.",
  },
  owns: ["../src/url.ts", "../src/crawl.ts#normalizeSeeds"],
  histories: {
    arbitrary: fc.record({
      input: fc.constantFrom("page", "seeds", "webhook"),
      urls: fc.array(url, { minLength: 1, maxLength: 3 }),
    }),
    runs: 500,
    fixedSeeds: [1],
    states: ["sent", "rejected"],
    constructed: [
      ...(["page", "webhook"] as const).flatMap((input) =>
        faultNames.map((fault) => ({
          name: `${input}: ${fault}`,
          enters: ["rejected"],
          build: (h: History) => ({ input, urls: [{ ...h.urls[0]!, fault }] }),
        })),
      ),
      {
        name: "several seeds",
        enters: ["sent"],
        build: (h) => ({ input: "seeds", urls: [h.urls[0]!, h.urls[0]!].map((part) => ({ ...part, fault: NONE })) }),
      },
    ],
  },
  // Only seeds take several URLs.
  resolve: ({ input, urls }) => ({
    input,
    urls: (input === "seeds" ? urls : urls.slice(0, 1)).map((part) =>
      input === "seeds" && notInSeeds.includes(part.fault) ? { ...part, fault: NONE } : part,
    ),
  }),
  model({ urls }) {
    if (urls.some(({ fault }) => fault !== NONE)) return null;
    return urls
      .map(({ scheme, host, port, tail }) => `${scheme === "" ? "https://" : scheme.toLowerCase()}${host}${port}${tail}`)
      .join(" ");
  },
  reached: (_plan, _trace, expected) => [expected === null ? "rejected" : "sent"],
  async driver({ input, urls }, observe) {
    const text = urls
      .map(({ scheme, host, port, tail, before, after, fault }) => {
        const core = fault === NONE ? `${scheme}${host}${port}${tail}` : faults[fault]!(host, tail);
        return `${before}${core}${after}`;
      })
      .join(" ");
    const { fetch, sent } = recordingFetch(() => json({ jobs: [] }));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch });
    const result = await outcomeOf(async () => {
      if (input === "page") await extract(client, text);
      else if (input === "seeds") await crawl(client, text).next();
      else await crawl(client, "example.com", { notifyWebhook: text }).next();
    });
    observe("rejected", !result.ok && result.error instanceof ValidationError);
    const key = { page: "url", seeds: "seeds", webhook: "notifyWebhook" }[input];
    observe("sent", sent.map(({ query }) => query.filter(([name]) => name === key).map(([, value]) => value)));
  },
  check(_plan, trace, expected) {
    return (
      differs("rejected", "valid or rejected", trace[0]?.value, expected === null) ??
      differs("sent", "sent unchanged", trace[1]?.value, expected === null ? [] : [[expected]]) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a rejected URL that is sent after all",
      history: { constructed: "page: httpx scheme" },
      law: "sent unchanged",
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "sent" ? { ...entry, value: [["https://x"]] } : entry)),
    },
  ],
});
