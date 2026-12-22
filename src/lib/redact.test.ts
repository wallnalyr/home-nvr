import { describe, expect, it } from "vitest";
import { redactCredentials, redactDeep, withoutRtspUrls } from "@/lib/redact";

describe("redactCredentials", () => {
  it("masks the login in a URL, whatever the password contains", () => {
    for (const password of ["plain", "pa/ss", "P@ssw0rd", 'my"pass']) {
      const out = redactCredentials(
        `front: rtsp://admin:${password}@192.0.2.10:554/live`,
      );
      expect(out).toBe("front: rtsp://***@192.0.2.10:554/live");
    }
  });

  it("covers other schemes and leaves URLs without a login alone", () => {
    expect(redactCredentials("mqtt://user:pw@mqtt:1883")).toBe("mqtt://***@mqtt:1883");
    expect(redactCredentials("mqtt://mqtt:1883")).toBe("mqtt://mqtt:1883");
    expect(redactCredentials("mailto:you@example.com")).toBe("mailto:you@example.com");
  });
});

describe("redactDeep", () => {
  it("masks strings at any depth and keeps everything else", () => {
    expect(
      redactDeep({
        streams: { front: ["rtsp://a:b@192.0.2.10/live"] },
        port: 1883,
        on: true,
        none: null,
      }),
    ).toEqual({
      streams: { front: ["rtsp://***@192.0.2.10/live"] },
      port: 1883,
      on: true,
      none: null,
    });
  });
});

describe("withoutRtspUrls", () => {
  it("drops both URLs and leaves the original untouched", () => {
    const camera = { slug: "front", rtspUrl: "rtsp://x", rtspSubUrl: null };
    expect(withoutRtspUrls(camera)).toEqual({ slug: "front" });
    expect(camera.rtspUrl).toBe("rtsp://x");
  });
});
