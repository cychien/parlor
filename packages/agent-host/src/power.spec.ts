import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DARK_WAKE_CHECK_MS, FULL_WAKE_HOLDS_MS, systemPower } from "./power.js";

const FULL = 15;
const DARK = 9;

describe("systemPower", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const settled = async (promise: Promise<void>) => {
    let done = false;
    void promise.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    return done;
  };

  it("is awake in a full wake, and asks again only once the answer is old", async () => {
    const capabilities = vi.fn(async () => FULL);
    const power = systemPower({ capabilities });

    expect(await settled(power.awake())).toBe(true);
    expect(await settled(power.awake())).toBe(true);
    expect(capabilities).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(FULL_WAKE_HOLDS_MS);
    expect(await settled(power.awake())).toBe(true);
    expect(capabilities).toHaveBeenCalledTimes(2);
  });

  it("holds every caller through a dark wake and lets them all go at the full one", async () => {
    let now = FULL;
    const capabilities = vi.fn(async () => now);
    const power = systemPower({ capabilities });
    await settled(power.awake());

    await vi.advanceTimersByTimeAsync(FULL_WAKE_HOLDS_MS);
    now = DARK;
    const first = power.awake();
    const second = power.awake();
    expect(await settled(first)).toBe(false);
    await vi.advanceTimersByTimeAsync(DARK_WAKE_CHECK_MS * 3);
    expect(await settled(second)).toBe(false);

    now = FULL;
    await vi.advanceTimersByTimeAsync(DARK_WAKE_CHECK_MS);
    expect(await settled(first)).toBe(true);
    expect(await settled(second)).toBe(true);
    expect(capabilities).toHaveBeenCalledTimes(6);
  });

  it("counts as awake when the capability cannot be read", async () => {
    const power = systemPower({ capabilities: async () => undefined });
    expect(await settled(power.awake())).toBe(true);
  });
});
