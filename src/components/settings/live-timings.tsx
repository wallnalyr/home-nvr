"use client";

import { useSyncExternalStore } from "react";
import { Timer } from "lucide-react";
import { readLiveTimings, type LiveOpening } from "@/lib/live-timings";

const SHOWN = 5;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

let cached: { raw: string; list: LiveOpening[] } = { raw: "[]", list: [] };
function snapshot(): LiveOpening[] {
  const list = readLiveTimings().slice(0, SHOWN);
  const raw = JSON.stringify(list);
  if (raw !== cached.raw) cached = { raw, list };
  return cached.list;
}
const EMPTY: LiveOpening[] = [];
const subscribe = () => () => {};

const TITLES: Record<LiveOpening["kind"], string> = {
  open: "Opened the app",
  later: "Opened live view",
  return: "Came back to live view",
};

// Before "later" existed, time on the login page counted as part of the
// opening, and the pictures that came after it did not
const isMistaken = (o: LiveOpening) => o.kind === "open" && o.live.length === 0 && o.app > 30_000;

function Row({ opening: o }: { opening: LiveOpening }) {
  const steps = [
    o.page !== null && `page ${seconds(o.page)}${o.saved ? " (saved copy)" : ""}`,
    o.page !== null && `app ready ${seconds(o.app)}`,
    o.connected !== undefined && `name found ${seconds(o.lookup ?? 0)}`,
    o.connected !== undefined && `connected ${seconds(o.connected)}`,
    o.server !== undefined && `server answered ${seconds(o.server)}`,
    o.live.length > 1 && `all ${o.live.length} live ${seconds(Math.max(...o.live))}`,
    o.full.length === o.cameras
      ? `full quality ${seconds(Math.max(...o.full))}`
      : `full quality ${o.full.length} of ${o.cameras}`,
    o.full.length < o.cameras &&
      o.upgrade &&
      (o.upgrade.keyframe === null
        ? `camera ${o.upgrade.camera} waited for a keyframe`
        : `camera ${o.upgrade.camera} got a keyframe after ${seconds(o.upgrade.keyframe)}`),
    o.tooSlow && "too slow for more",
    o.gaps && `frames missing ${o.gaps}x`,
    // With all at full quality, that happened while live view was closed
    o.left !== undefined &&
      `${o.full.length === o.cameras ? "was closed" : "left"} after ${seconds(o.left)}`,
    o.direct && `${o.direct} without the relay`,
    o.kb !== null && `${o.kb} KB first`,
    `light start ${o.light} of ${o.cameras}`,
    o.how?.length && `played as ${o.how.map((how) => how || "nothing").join(" / ")}`,
    o.dropped?.length && `gave up on ${o.dropped.join("; ")}`,
    o.hidden?.length && `picture stayed on the canvas for ${o.hidden.join("; ")}`,
  ].filter(Boolean);
  return (
    <li className="border-t border-border/50 pt-2">
      <div className="flex items-center justify-between text-sm">
        <span>{TITLES[o.kind]}</span>
        <span className="font-medium tabular-nums">{o.live.length > 0 ? seconds(o.live[0]) : "no picture"}</span>
      </div>
      <p className="text-xs text-muted-foreground mt-0.5">
        {new Date(o.at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}: {steps.join(", ")}
      </p>
    </li>
  );
}

/** Where the time went when live view was last opened on this device. */
export function LiveTimingsCard() {
  const openings = useSyncExternalStore(subscribe, snapshot, () => EMPTY).filter(
    (o) => o.live?.length > 0 || (o.dropped?.length && !isMistaken(o)),
  );
  return (
    <div className="rounded-xl bg-card shadow-sm p-3">
      <div className="flex items-center gap-3">
        <div className="rounded-lg bg-secondary p-2">
          <Timer className="h-4 w-4 text-foreground/60" />
        </div>
        <div>
          <span className="text-sm font-medium">Live view start on this device</span>
          <p className="text-xs text-muted-foreground mt-0.5">
            Time until the first camera moves
          </p>
        </div>
      </div>
      {openings.length === 0 ? (
        <p className="text-xs text-muted-foreground mt-3">
          Nothing yet. Open live view, then look here again.
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {openings.map((o) => (
            <Row key={o.at} opening={o} />
          ))}
        </ul>
      )}
    </div>
  );
}
