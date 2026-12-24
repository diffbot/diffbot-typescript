import { describe, expect, it } from "vitest";
import { ValidationError, validatePublicUrl } from "../src/index.js";

describe("validatePublicUrl", () => {
  it.each([
    "http://example.com",
    "https://example.com:8443/path?q=1#frag",
    "HTTPS://Example.COM/",
    "https://8.8.8.8/",
    "https://168.63.129.16/",
    "https://100.63.255.255/",
    "https://100.128.0.0/",
    "https://172.15.255.255/",
    "https://172.32.0.0/",
    "https://192.169.0.1/",
    "https://198.20.0.1/",
    "https://223.255.255.255/",
    "https://[2606:4700:4700::1111]/",
    "https://[::ffff:8.8.8.8]/",
    "https://[64:ff9b::808:808]/",
    "https://localhost.example.com/",
    "https://internal.example.com/",
    "https://example.com/a?next=http://127.0.0.1&p=a\\b",
    "https://bücher.example/",
  ])("accepts %s", (url) => {
    expect(validatePublicUrl(url)).toBeInstanceOf(URL);
  });

  it.each([
    // scheme
    "ftp://example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hi",
    "example.com",
    "//example.com",
    "http:example.com",
    "",
    // credentials
    "https://user:pass@example.com",
    "https://user@example.com",
    "https://:pass@example.com",
    "https://@example.com",
    // control characters, parser differentials, malformed
    "https://example.com/\n",
    "https://exa\tmple.com",
    "https://example.com/\x00",
    "https://example.com/\x85",
    "https://example.com\\@127.0.0.1/",
    "https://",
    "https://exa mple.com",
    "https://example.com/a b",
    "https:///example.com",
    "https://999.999.999.999/",
    // loopback, including shorthand spellings new URL() normalizes
    "http://127.0.0.1",
    "http://127.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://0177.0.0.1",
    "http://%31%32%37.0.0.1",
    "http://１２７.０.０.１",
    "http://127.0.0.1.",
    "http:///127.0.0.1",
    "http://0",
    "http://0.0.0.0",
    // private, link-local, CGNAT, metadata, reserved
    "http://10.0.0.1",
    "http://172.16.0.1",
    "http://172.31.255.255",
    "http://192.168.1.1",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1",
    "http://100.100.100.200",
    "http://100.127.255.255",
    "http://192.0.0.192",
    "http://192.0.2.1",
    "http://192.88.99.1",
    "http://198.18.0.1",
    "http://198.19.255.255",
    "http://198.51.100.1",
    "http://203.0.113.1",
    "http://224.0.0.1",
    "http://240.0.0.1",
    "http://255.255.255.255",
    // IPv6
    "http://[::]",
    "http://[::1]:8080/",
    "http://[0:0:0:0:0:0:0:1]",
    "http://[::ffff:127.0.0.1]",
    "http://[::ffff:a9fe:a9fe]",
    "http://[::ffff:10.0.0.1]",
    "http://[::127.0.0.1]",
    "http://[::ffff:0:127.0.0.1]",
    "http://[64:ff9b::7f00:1]",
    "http://[64:ff9b:1::1]",
    "http://[fc00::1]",
    "http://[fd00:ec2::254]",
    "http://[fe80::1]",
    "http://[fec0::1]",
    "http://[ff02::1]",
    "http://[100::1]",
    "http://[2001::1]",
    "http://[2001:db8::1]",
    "http://[2002:7f00:1::]",
    "http://[3fff::1]",
    // names
    "http://localhost:3000",
    "http://LOCALHOST",
    "http://localhost.",
    "http://app.localhost",
    "http://localhost.localdomain",
    "http://printer.local",
    "http://db.internal",
    "http://db.internal..",
    "http://metadata",
    "http://metadata.google",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://instance-data",
  ])("rejects %j", (url) => {
    expect(() => validatePublicUrl(url)).toThrow(ValidationError);
  });

  it("does not quote the URL in the error", () => {
    expect(() => validatePublicUrl("https://user:hunter2@example.com")).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("hunter2") as string }) as Error,
    );
  });
});
