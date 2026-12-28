/**
 * URL / SSRF validation for caller-supplied page URLs. Runtime-neutral: it inspects the
 * URL text only and does no DNS lookup, so a public hostname that resolves (or redirects)
 * to a private address is not caught here.
 */
import { ValidationError } from "./errors.js";

const CONTROL_CHARS = /\p{Cc}/u;

const BLOCKED_HOSTS: readonly string[] = [
  "localhost",
  "localhost.localdomain",
  "local",
  "internal",
  "metadata",
  "metadata.google",
  "instance-data",
  "metadata.goog",
  "metadata.tencentyun.com",
  "metadata.packet.net",
  "metadata.platformequinix.com",
  "home.arpa",
];
const BLOCKED_HOST_SUFFIXES: readonly string[] = [".localhost", ".local", ".internal", ".home.arpa"];

/** `[first address, prefix length]` of every IPv4 range that is not a public destination. */
const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT (includes the 100.100.100.200 metadata address)
  ["127.0.0.0", 8], // loopback
  ["168.63.129.16", 32], // Azure metadata
  ["169.254.0.0", 16], // link-local (includes 169.254.169.254 metadata)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

/** Parses the dotted-quad form `new URL()` normalizes every IPv4 spelling to. */
function parseIpv4(host: string): number | undefined {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return undefined;
  return host.split(".").reduce((address, octet) => address * 256 + Number(octet), 0);
}

function isBlockedIpv4(address: number): boolean {
  return BLOCKED_IPV4_RANGES.some(([base, prefix]) => {
    const blockSize = 2 ** (32 - prefix);
    return Math.floor(address / blockSize) === Math.floor((parseIpv4(base) ?? 0) / blockSize);
  });
}

/** Expands the compressed, all-hex form `new URL()` serializes IPv6 to into 8 groups. */
function parseIpv6(address: string): number[] {
  const [head = "", tail] = address.split("::");
  const groups = (part: string): number[] => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const left = groups(head);
  if (tail === undefined) return left;
  const right = groups(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function isBlockedIpv6(address: string): boolean {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = parseIpv6(address);
  // IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) reach the embedded IPv4 address.
  const mapped = a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff;
  const nat64 = a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0;
  if (mapped || nat64) return isBlockedIpv4(g * 0x10000 + h);

  // Only global unicast (2000::/3) is public; this drops ::, ::1, fc00::/7, fe80::/10, ff00::/8, ...
  if ((a & 0xe000) !== 0x2000) return true;
  return (
    (a === 0x2001 && b < 0x200) || // IETF protocol assignments, incl. Teredo
    (a === 0x2001 && b === 0xdb8) || // documentation
    a === 0x2002 || // 6to4
    (a === 0x3fff && b < 0x1000) // documentation
  );
}

function isBlockedHost(hostname: string): boolean {
  if (hostname.startsWith("[")) return isBlockedIpv6(hostname.slice(1, -1));
  const host = hostname.replace(/\.+$/, "");
  const ipv4 = parseIpv4(host);
  if (ipv4 !== undefined) return isBlockedIpv4(ipv4);
  return !host || BLOCKED_HOSTS.includes(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Parses an absolute `http(s)` URL that has a host and no credentials, whitespace or control character. */
function parsePageUrl(url: string): URL {
  if (CONTROL_CHARS.test(url)) {
    throw new ValidationError("URL must not contain control characters");
  }
  if (/\s/.test(url)) {
    throw new ValidationError("URL must not contain whitespace");
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new ValidationError("URL must start with http:// or https://");
  }
  // `new URL()` reads "\" as "/", other parsers may not, so they could see a different host.
  if (/^[^?#]*\\/.test(url)) {
    throw new ValidationError("URL must not contain backslashes before the query string");
  }
  const authority = /^[^:]+:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";
  // `new URL()` skips extra slashes, so "https:///a.com" would otherwise pass.
  if (!authority) throw new ValidationError("URL must have a host");
  // Also catches an empty user name ("https://@a.com"), which `new URL()` drops.
  if (authority.includes("@")) {
    throw new ValidationError("URL must not include a username or password");
  }
  try {
    return new URL(url);
  } catch {
    throw new ValidationError("URL is not valid");
  }
}

/**
 * Check that `url` is an `http:`/`https:` URL pointing at a public host, and return it
 * parsed. Throws `ValidationError` for whitespace, control characters, other schemes, embedded
 * credentials, and loopback, private, link-local, CGNAT, reserved or metadata hosts
 * (IP literals in any spelling `new URL()` normalizes, IPv4-mapped IPv6, `localhost`,
 * `.local`, `.internal`, `.home.arpa`). The URL itself is never quoted back: it may hold a secret.
 */
export function validatePublicUrl(url: string): URL {
  const parsed = parsePageUrl(url);
  if (isBlockedHost(parsed.hostname.toLowerCase())) {
    throw new ValidationError("URL host is not allowed: it is not a public address");
  }
  return parsed;
}

/**
 * The page URL to send for a caller's `url`: outer whitespace trimmed, the scheme in lower
 * case, and `https://` added when there is no scheme. Nothing else changes. Throws
 * `ValidationError` for anything `validatePublicUrl` rejects, except that `allowNonPublic`
 * accepts any host.
 */
export function normalizePageUrl(url: string, allowNonPublic: boolean): string {
  // Defends against a plain-JS caller passing a non-string.
  if (typeof url !== "string") throw new ValidationError("URL must be a string");
  const trimmed = url.trim();
  if (!trimmed) throw new ValidationError("URL must not be empty");
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(trimmed)?.[0];
  // "a.com:8080/x" is a host and port, not the scheme "a.com:".
  const hasScheme = scheme !== undefined && !/^\d+(?:[/?#]|$)/.test(trimmed.slice(scheme.length));
  const normalized = hasScheme
    ? scheme.toLowerCase() + trimmed.slice(scheme.length)
    : `https://${trimmed}`;
  if (allowNonPublic) parsePageUrl(normalized);
  else validatePublicUrl(normalized);
  return normalized;
}
