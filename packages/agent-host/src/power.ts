import { execFile } from "node:child_process";

import { logEvent } from "./log.js";

/** IOPMrootDomain's graphics capability: set in a full wake, clear in a dark wake (Power Nap, maintenance). */
const GRAPHICS = 0x2;
/** How long a full wake is taken as still holding; a computer that slept meanwhile is asked again. */
export const FULL_WAKE_HOLDS_MS = 10_000;
export const DARK_WAKE_CHECK_MS = 2_000;

/** Whether this computer is fully awake, so its requests to apps go out only then. */
export interface Power {
  /** Resolves at once when fully awake; during a dark wake, once the full wake comes. */
  awake(): Promise<void>;
}

export const alwaysAwake: Power = { awake: () => Promise.resolve() };

export interface PowerDeps {
  /** `System Capabilities` of the power root domain; undefined when it cannot be read. */
  readonly capabilities: () => Promise<number | undefined>;
  readonly now?: (() => number) | undefined;
  readonly checkEveryMs?: number | undefined;
}

/**
 * A Mac asleep wakes in the dark every quarter hour or so for a few seconds. Holding requests
 * then keeps the apps' servers, and the databases behind them, asleep through the night.
 * A capability it cannot read counts as awake.
 */
export function systemPower(deps: PowerDeps): Power {
  const now = deps.now ?? Date.now;
  const checkEveryMs = deps.checkEveryMs ?? DARK_WAKE_CHECK_MS;
  let fullAt: number | undefined;
  let waiting: Promise<void> | undefined;

  const fullWake = async () => {
    const capabilities = await deps.capabilities();
    return capabilities === undefined || (capabilities & GRAPHICS) !== 0;
  };

  const untilFullWake = async () => {
    let dark = false;
    for (;;) {
      if (await fullWake()) {
        fullAt = now();
        if (dark) logEvent("full_wake", {});
        return;
      }
      if (!dark) logEvent("dark_wake", {});
      dark = true;
      await new Promise((resolve) => setTimeout(resolve, checkEveryMs));
    }
  };

  return {
    awake() {
      if (fullAt !== undefined && now() - fullAt < FULL_WAKE_HOLDS_MS) {
        return Promise.resolve();
      }
      waiting ??= untilFullWake().finally(() => (waiting = undefined));
      return waiting;
    },
  };
}

/** `ioreg`'s reading of IOPMrootDomain. */
export function macCapabilities(): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile(
      "ioreg",
      ["-r", "-d", "1", "-n", "IOPMrootDomain"],
      { timeout: 5_000 },
      (error, stdout) => {
        const found = error ? null : /"System Capabilities" = (\d+)/.exec(stdout);
        resolve(found ? Number(found[1]) : undefined);
      },
    );
  });
}
