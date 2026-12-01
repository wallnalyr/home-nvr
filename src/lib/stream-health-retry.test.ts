import { describe, expect, it } from "vitest";
import { shouldRetryOnHealth } from "./stream-health-retry";

describe("shouldRetryOnHealth", () => {
  it("does not restart an in-flight connection on the first health response", () => {
    expect(shouldRetryOnHealth(undefined, false, "connecting")).toBe(false);
    expect(shouldRetryOnHealth(undefined, false, "live")).toBe(false);
  });

  it("retries on first health response if the client already gave up", () => {
    expect(shouldRetryOnHealth(undefined, false, "offline")).toBe(true);
  });

  it("retries when the server reports the camera back online", () => {
    expect(shouldRetryOnHealth(true, false, "offline")).toBe(true);
    expect(shouldRetryOnHealth(true, false, "connecting")).toBe(true);
    expect(shouldRetryOnHealth(true, false, "live")).toBe(false);
  });

  it("ignores unchanged or offline health", () => {
    expect(shouldRetryOnHealth(false, false, "offline")).toBe(false);
    expect(shouldRetryOnHealth(false, true, "offline")).toBe(false);
    expect(shouldRetryOnHealth(undefined, undefined, "offline")).toBe(false);
  });
});
