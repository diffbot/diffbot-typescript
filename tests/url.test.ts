import { describe, expect, it } from "vitest";
import { ValidationError, validatePublicUrl } from "../src/index.js";

describe("validatePublicUrl", () => {
  it.each([
    "http://example.com",
    "https://example.com:8443/path?q=1#frag",
    "HTTPS://Example.COM/",
    "https://8.8.8.8/",
    "https://[2606:4700:4700::1111]/",
    "https://example.com/a?next=http://127.0.0.1&p=a\\b",
    "https://bücher.example/",
  ])("accepts %s", (url) => {
    expect(validatePublicUrl(url)).toBeInstanceOf(URL);
  });

  it.each([
    // scheme
    "ftp://example.com",
    "data:text/html,hi",
    "example.com",
    "//example.com",
    "",
    // credentials
    "https://user:pass@example.com",
    "https://:pass@example.com",
    // control characters, parser differentials, malformed
    "https://example.com/\n",
    "https://example.com/\x00",
    "https://example.com\\@127.0.0.1/",
    "https://exa mple.com",
    // loopback, including shorthand spellings new URL() normalizes
    "http://127.0.0.1",
    "http://127.1",
    "http://%31%32%37.0.0.1",
    "http://１２７.０.０.１",
    // private
    "http://10.0.0.1",
    // IPv6
    "http://[::1]:8080/",
    "http://[0:0:0:0:0:0:0:1]",
    "http://[::ffff:127.0.0.1]",
    "http://[::127.0.0.1]",
    "http://[::ffff:0:127.0.0.1]",
    "http://[64:ff9b:1::1]",
    "http://[fc00::1]",
    "http://[fec0::1]",
    "http://[100::1]",
    "http://[2001::1]",
    "http://[2002:7f00:1::]",
    "http://[3fff::1]",
    // names
    "http://localhost:3000",
    "http://localhost.localdomain",
    "http://db.internal..",
  ])("rejects %j", (url) => {
    expect(() => validatePublicUrl(url)).toThrow(ValidationError);
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://100.100.100.200",
    "http://192.0.0.192",
    "http://168.63.129.16",
    "http://[::ffff:168.63.129.16]",
    "http://[fd00:ec2::254]",
    "http://metadata",
    "http://metadata.google",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.goog",
    "http://instance-data",
    "http://metadata.tencentyun.com",
    "http://metadata.packet.net",
    "http://metadata.platformequinix.com",
    "http://home.arpa",
    "http://router.home.arpa",
  ])("rejects the cloud metadata or home network host %j", (url) => {
    expect(() => validatePublicUrl(url)).toThrow(ValidationError);
  });

  it("does not quote the URL in the error", () => {
    expect(() => validatePublicUrl("https://user:hunter2@example.com")).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("hunter2") as string }) as Error,
    );
  });
});
