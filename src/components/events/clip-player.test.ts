import { afterEach, describe, expect, it, vi } from "vitest";
import { clipSource } from "@/components/events/clip-player";

const event = { id: "1766900000.123456-abc123", camera: "front_door", start_time: 1766900000.123456, end_time: 1766900012.5 };

describe("where the clip of an event is", () => {
  afterEach(() => vi.useRealTimers());

  it("is its camera's recordings, from a little before to a little after", () => {
    expect(clipSource(event, 5)).toBe("/api/frigate/vod/front_door/start/1766899995.123/end/1766900017.500");
  });

  it("ends now while the event is still going on", () => {
    vi.useFakeTimers({ now: 1766900100_400 });
    expect(clipSource({ ...event, end_time: null }, 5)).toBe(
      "/api/frigate/vod/front_door/start/1766899995.123/end/1766900101.000",
    );
  });
});
