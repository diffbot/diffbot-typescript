/**
 * This oracle owns which hosts a page URL may name. The model is a table of address ranges,
 * applied to a number; the driver writes that number in every spelling a URL parser accepts,
 * so a check of the text alone ("starts with 127.") is caught.
 *
 *     extract(client, "http://0x7f000001/")          // → ValidationError, nothing sent
 *     extract(client, "http://[::ffff:10.0.0.1]/")   // → ValidationError, nothing sent
 *     extract(client, "http://8.8.8.8/")             // → sent
 */
import { crawl, DiffbotClient, extract, ValidationError } from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { outcomeOf } from "../support/calls.js";
import { json, recordingFetch } from "../support/transport.js";

const ip = (a: number, b: number, c: number, d: number) => ((a * 256 + b) * 256 + c) * 256 + d;

/** First and last address of every range the law names. */
const ranges: ReadonlyArray<readonly [name: string, first: number, last: number]> = [
  ["unspecified and this network", ip(0, 0, 0, 0), ip(0, 255, 255, 255)],
  ["private", ip(10, 0, 0, 0), ip(10, 255, 255, 255)],
  ["shared", ip(100, 64, 0, 0), ip(100, 127, 255, 255)],
  ["loopback", ip(127, 0, 0, 0), ip(127, 255, 255, 255)],
  ["link-local", ip(169, 254, 0, 0), ip(169, 254, 255, 255)],
  ["Azure metadata", ip(168, 63, 129, 16), ip(168, 63, 129, 16)],
  ["private", ip(172, 16, 0, 0), ip(172, 31, 255, 255)],
  ["reserved for the IETF", ip(192, 0, 0, 0), ip(192, 0, 0, 255)],
  ["documentation", ip(192, 0, 2, 0), ip(192, 0, 2, 255)],
  ["reserved, was 6to4 relay", ip(192, 88, 99, 0), ip(192, 88, 99, 255)],
  ["private", ip(192, 168, 0, 0), ip(192, 168, 255, 255)],
  ["benchmarking", ip(198, 18, 0, 0), ip(198, 19, 255, 255)],
  ["documentation", ip(198, 51, 100, 0), ip(198, 51, 100, 255)],
  ["documentation", ip(203, 0, 113, 0), ip(203, 0, 113, 255)],
  ["multicast", ip(224, 0, 0, 0), ip(239, 255, 255, 255)],
  ["reserved", ip(240, 0, 0, 0), ip(255, 255, 255, 255)],
];
const LAST = 2 ** 32 - 1;
const isNonPublic = (address: number) => ranges.some(([, first, last]) => address >= first && address <= last);

const octets = (n: number) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256);
const low16 = (n: number) => (n % 65536).toString(16);
const high16 = (n: number) => Math.floor(n / 65536).toString(16);
const spellings: Record<string, (n: number) => string> = {
  dotted: (n) => octets(n).join("."),
  "dotted with a trailing dot": (n) => `${octets(n).join(".")}.`,
  short: (n) => `${octets(n)[0]!.toString()}.${(n % 2 ** 24).toString()}`,
  integer: (n) => n.toString(),
  hexadecimal: (n) => `0x${n.toString(16)}`,
  octal: (n) => octets(n).map((octet) => `0${octet.toString(8)}`).join("."),
  "IPv4-mapped": (n) => `[::ffff:${octets(n).join(".")}]`,
  "IPv4-mapped, hexadecimal": (n) => `[0:0:0:0:0:FFFF:${high16(n)}:${low16(n)}]`,
  NAT64: (n) => `[64:ff9b::${high16(n)}:${low16(n)}]`,
};

/** Hosts that are not IPv4 addresses, and whether they are public. */
const named: Readonly<Record<string, boolean>> = {
  localhost: false,
  "LocalHost.": false,
  "app.localhost": false,
  "printer.local": false,
  "db.INTERNAL": false,
  "metadata.google.internal.": false,
  metadata: false,
  "METADATA.": false,
  "metadata.google": false,
  "metadata.goog": false,
  "instance-data": false,
  "metadata.tencentyun.com": false,
  "metadata.packet.net": false,
  "metadata.platformequinix.com": false,
  "home.arpa": false,
  "router.home.arpa": false,
  "[::1]": false,
  "[::]": false,
  "[fe80::1]": false,
  "[fd00::1]": false,
  "[ff02::1]": false,
  "[2001:db8::1]": false,
  "[2606:4700:4700::1111]": true,
  "[2a00:1450:4001:81b::200e]": true,
  "example.com": true,
  "localhost.example.com": true,
  "notlocalhost.com": true,
  "internal.example.com": true,
  "mylocal": true,
  "metadata.example.com": true,
  "mymetadata.goog": true,
  "tencentyun.com": true,
  "myhome.arpa": true,
  "home.arpa.example.com": true,
};

interface History {
  host: { address: number; spelling: string } | { name: string };
  input: "page" | "seed" | "webhook";
  allowed: boolean;
}

const input = fc.constantFrom<History["input"]>("page", "seed", "webhook");
const edges = [...new Set(ranges.flatMap(([, first, last]) => [first - 1, first, last, last + 1]))].filter(
  (n) => n >= 0 && n <= LAST,
);

oracleProperty<History, boolean>({
  id: "law-05-non-public-hosts",
  law: {
    statement:
      "For every IPv4 address in every spelling, IPv6 address that embeds one, and host name, a page URL, crawl seed or webhook is rejected with a ValidationError and nothing is sent exactly when the host is not public, unless the client was created to allow it.",
    authority:
      "LAW-05, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-05; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "No DNS lookup is made, so a public name that resolves to a private address passes. Native IPv6 ranges are sampled by one address each. Of the clouds' metadata host names, only the ones the law lists are refused.",
  },
  owns: ["../src/url.ts"],
  histories: {
    arbitrary: fc.record({
      host: fc.oneof(
        {
          weight: 6,
          arbitrary: fc.record({
            address: fc.oneof(fc.constantFrom(...edges), fc.integer({ min: 0, max: LAST })),
            spelling: fc.constantFrom(...Object.keys(spellings)),
          }),
        },
        { weight: 1, arbitrary: fc.record({ name: fc.constantFrom(...Object.keys(named)) }) },
      ),
      input,
      allowed: fc.boolean(),
    }),
    runs: 800,
    fixedSeeds: [1],
    bases: 3,
    states: ["public", "non-public refused", "non-public allowed"],
    constructed: [
      ...edges.map((address) => ({
        name: `edge ${octets(address).join(".")}`,
        enters: [isNonPublic(address) ? "non-public refused" : "public"],
        build: (h: History) => ({
          ...h,
          allowed: false,
          host: { address, spelling: "spelling" in h.host ? h.host.spelling : "dotted" },
        }),
      })),
      ...Object.entries(named).map(([name, isPublic]) => ({
        name,
        enters: [isPublic ? "public" : "non-public refused"],
        build: (h: History) => ({ ...h, allowed: false, host: { name } }),
      })),
      {
        name: "metadata address, allowed",
        enters: ["non-public allowed"],
        build: (h) => ({ ...h, allowed: true, host: { address: ip(169, 254, 169, 254), spelling: "dotted" } }),
      },
    ],
  },
  model: ({ host }) => ("name" in host ? named[host.name]! : !isNonPublic(host.address)),
  reached: ({ allowed }, _trace, isPublic) => [
    isPublic ? "public" : allowed ? "non-public allowed" : "non-public refused",
  ],
  async driver({ host, input: where, allowed }, observe) {
    const url = `http://${"name" in host ? host.name : spellings[host.spelling]!(host.address)}/x`;
    const { fetch, sent } = recordingFetch(() => json({ jobs: [] }));
    const client = new DiffbotClient({ token: "test-token", retry: false, fetch, allowNonPublicUrls: allowed });
    const result = await outcomeOf(async () => {
      if (where === "page") await extract(client, url);
      else if (where === "seed") await crawl(client, `https://example.com ${url}`).next();
      else await crawl(client, "https://example.com", { notifyWebhook: url }).next();
    });
    observe("outcome", {
      rejected: !result.ok && result.error instanceof ValidationError,
      sent: sent.length,
    });
  },
  check({ allowed }, trace, isPublic) {
    const accepted = isPublic || allowed;
    return (
      differs("outcome", "non-public hosts refused", trace[0]?.value, { rejected: !accepted, sent: accepted ? 1 : 0 }) ?? pass
    );
  },
  calibrations: [
    {
      name: "the opposite answer",
      history: { constructed: "example.com" },
      law: "non-public hosts refused",
      corrupt: (trace) =>
        trace.map((entry) => {
          const { rejected } = entry.value as { rejected: boolean };
          return { ...entry, value: { rejected: !rejected, sent: rejected ? 1 : 0 } };
        }),
    },
  ],
});
