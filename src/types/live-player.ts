// Adapted from Frigate's web app (MIT License, Copyright (c) 2026 Frigate,
// Inc.), see THIRD_PARTY_NOTICES.md.

export type LivePlayerMode = "mse" | "webrtc" | "jsmpeg";

export type LivePlayerError = "stalled" | "startup" | "mse-decode" | "mse-codec" | "not-allowed";

export type LiveHealthSample = {
  bytes: number;
  mediaSeconds: number;
  wallSeconds: number;
};

export type LiveAutoReason = "bandwidth" | "codec" | "saveData" | "floor";
