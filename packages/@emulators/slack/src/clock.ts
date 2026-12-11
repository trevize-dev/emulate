import type { Store } from "@emulators/core";

const CLOCK_OFFSET_KEY = "slack.clock_offset_ms";

export function slackNowMs(store: Store): number {
  const offset = store.getData<number>(CLOCK_OFFSET_KEY) ?? 0;
  return Date.now() + offset;
}

export function slackNowSeconds(store: Store): number {
  return Math.floor(slackNowMs(store) / 1000);
}

export function advanceSlackClockMs(store: Store, deltaMs: number): number {
  const current = store.getData<number>(CLOCK_OFFSET_KEY) ?? 0;
  const next = current + deltaMs;
  store.setData(CLOCK_OFFSET_KEY, next);
  return next;
}

export function setSlackClockOffsetMs(store: Store, offsetMs: number): void {
  store.setData(CLOCK_OFFSET_KEY, offsetMs);
}
