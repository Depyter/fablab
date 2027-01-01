import { describe, expect, it } from "vitest";
import { validateWebhookUrl } from "./webhook";

describe("webhook URL validation", () => {
  it("validates and canonicalizes webhook URLs against SSRF", () => {
    for (const [input, expected] of [
      [
        " https://Webhook.Example.COM/hook?b=2&a=1 ",
        "https://webhook.example.com/hook?b=2&a=1",
      ],
      ["https://8.8.8.8/hook", "https://8.8.8.8/hook"],
      [
        "https://[2606:4700:4700::1111]/hook",
        "https://[2606:4700:4700::1111]/hook",
      ],
      ["https://192.0.1.1/hook", "https://192.0.1.1/hook"],
      ["https://198.20.0.1/hook", "https://198.20.0.1/hook"],
      [
        "https://[2001:4860:4860::8888]/hook",
        "https://[2001:4860:4860::8888]/hook",
      ],
      ["https://[2001:db9::1]/hook", "https://[2001:db9::1]/hook"],
      ["https://192.31.195.255/hook", "https://192.31.195.255/hook"],
      ["https://192.31.197.1/hook", "https://192.31.197.1/hook"],
      ["https://192.52.192.255/hook", "https://192.52.192.255/hook"],
      ["https://192.175.47.255/hook", "https://192.175.47.255/hook"],
      ["https://192.175.49.1/hook", "https://192.175.49.1/hook"],
      ["https://example.com./hook", "https://example.com./hook"],
    ] as const) {
      expect(validateWebhookUrl(input)).toBe(expected);
    }
    const blockedText = `
      http://example.org/hook ftp://example.org/hook javascript:alert(1)
      https://user:pass@example.org/hook https://localhost/hook https://LOCALHOST./hook
      https://foo.localhost/hook https://metadata.google.internal/computeMetadata/v1/
      https://printer.local/hook https://intranet/hook https://127.0.0.1/hook https://127.1/hook
      https://2130706433/hook https://0x7f000001/hook https://10.0.0.5/hook https://172.16.0.1/hook
      https://172.31.255.255/hook https://192.168.1.10/hook https://169.254.169.254/latest/meta-data/
      https://100.64.0.1/hook https://0.0.0.0/hook https://255.255.255.255/hook https://192.0.0.1/hook
      https://192.0.0.168/hook https://192.0.2.1/hook https://192.31.196.1/hook https://192.52.193.1/hook
      https://192.88.99.1/hook https://192.175.48.1/hook https://198.18.0.1/hook
      https://198.19.255.255/hook https://198.51.100.1/hook https://203.0.113.1/hook
      https://224.0.0.1/hook https://239.255.255.250/hook https://240.0.0.1/hook https://[::1]/hook
      https://[0:0:0:0:0:0:0:1]/hook https://[::]/hook https://[fc00::1]/hook https://[fd12:3456::1]/hook
      https://[fe80::1]/hook https://[::ffff:127.0.0.1]/hook https://[::ffff:10.0.0.1]/hook
      https://[::ffff:169.254.169.254]/hook https://[::ffff:8.8.8.8]/hook https://[64:ff9b::1]/hook
      https://[64:ff9b:1::1]/hook https://[100::1]/hook https://[2001::1]/hook https://[2001:2::1]/hook
      https://[2001:20::1]/hook https://[2001:2f::1]/hook https://[2001:db8::1]/hook
      https://[2002::1]/hook https://[fec0::1]/hook https://[ff02::1]/hook https://[4000::1]/hook
      https://[f000::1]/hook https://[fe00::1]/hook https://[::ffff:1:7f00:1]/hook
      https://printer.local../hook https://localhost../hook https://foo.localhost.../hook
      https://server.test../hook https://127.0.0.1../hook https://metadata.google.internal../hook
      https://example.com../hook https://1..2/hook https://.example.com/hook https://example..com/hook
      https://example.localdomain/hook https://example.home.arpa/hook https://printer.lan/hook
      https://server.corp/hook https://server.intranet/hook https://server.private/hook
      https://server.home/hook https://server.test/hook https://server.invalid/hook
      https://singlelabel/hook
    `;
    const blocked = [
      "",
      "   ",
      "not a url",
      "https://example.org/\npath",
      "https://exa\u0000mple.org/hook",
      ...blockedText.trim().split(/\s+/),
    ];
    for (const bad of blocked) {
      expect(() => validateWebhookUrl(bad), bad).toThrow();
    }
    expect(() => validateWebhookUrl("https://example.com../hook")).toThrow(
      /empty labels/,
    );
  });
  it("rejects non-canonical/octal/hex IPv4 literals fail-closed", () => {
    for (const blocked of [
      "https://0177.0.0.1/hook",
      "https://012.000.000.001/hook",
      "https://0x7f000001/hook",
      "https://192.168.001.001/hook",
    ]) {
      expect(() => validateWebhookUrl(blocked), blocked).toThrow();
    }
  });
});
