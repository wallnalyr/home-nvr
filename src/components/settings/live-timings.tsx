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

function Row({ opening: o }: { opening: LiveOpening }) {
  const steps = [
    o.page !== null && `page ${seconds(o.page)}${o.saved ? " (saved copy)" : ""}`,
    o.page !== null && `app ready ${seconds(o.app)}`,
    o.connected !== undefined && `name found ${seconds(o.lookup ?? 0)}`,
    o.connected !== undefined && `connected ${seconds(o.connected)}`,
    o.still?.length && `first picture ${seconds(o.still[0])}`,
    o.live.length > 0 && `first video ${seconds(o.live[0])}`,
    o.live.length === o.cameras
      ? o.cameras > 1 && `all ${o.cameras} ${seconds(Math.max(...o.live))}`
      : `video ${o.live.length} of ${o.cameras}`,
    o.full.length < o.cameras && `main stream ${o.full.length} of ${o.cameras}`,
    o.left !== undefined && `left after ${seconds(o.left)}`,
    o.how?.length && `played as ${o.how.map((how) => how || "nothing").join(" / ")}`,
    o.dropped?.length && `gave up on ${o.dropped.join("; ")}`,
  ].filter(Boolean);
  return (
    <li className="border-t border-border/50 pt-2">
      <div className="flex items-center justify-between text-sm">
        <span>{TITLES[o.kind]}</span>
        <span className="font-medium tabular-nums">{o.live.length > 0 ? seconds(o.live[0]) : "no video"}</span>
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
    // Not the ones that were only passed through
    (o) => o.live?.length || o.dropped?.length || o.left === undefined || o.left > 2000,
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
            Time until the video of the first camera plays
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
