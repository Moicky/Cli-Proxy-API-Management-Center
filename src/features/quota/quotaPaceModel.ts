/**
 * Quota pace: will the current window last until it resets at the average rate so far?
 *
 * Pure functions over timeline lanes; `now` is always passed in. Usage is compared with the time it
 * was loaded, not with `now`: a reading that ages in an open tab must not look like slower usage.
 */

import { HOUR_MS } from './quotaTimelineModel';
import type { TimelineLane } from './quotaTimelineModel';

/** Below this share of the window, whole-percent usage is too coarse to extrapolate. */
const MIN_ELAPSED_PERCENT = 3;

/** `unknown`: the known accounts run short, but others have no current data to rule on. */
export type QuotaPaceStatus = 'lasts' | 'runs-out' | 'exhausted' | 'early' | 'unknown';

export interface QuotaPace {
  /** Used share of the quota, 0..100. */
  used: number;
  /** Elapsed share of the window when the usage was loaded, 0..100. */
  elapsed: number;
  /** Used share expected at `resetMs`, capped at 100. */
  projected: number;
  resetMs: number;
  /** Set only when the quota runs out before `resetMs`. */
  runOutMs: number | null;
  status: QuotaPaceStatus;
}

export interface QuotaPaceReading {
  lane: TimelineLane;
  /** When the lane's usage was loaded. */
  observedMs: number;
}

export interface QuotaPaceAccount {
  lane: TimelineLane;
  pace: QuotaPace;
}

/** Accounts that can stand in for each other: same provider, quota group and window length. */
export interface QuotaPacePool {
  key: string;
  accounts: QuotaPaceAccount[];
  /** Accounts of this provider that have no current usage to forecast from. */
  missing: number;
  pace: QuotaPace;
}

interface PaceInput {
  used: number;
  elapsed: number;
  /** Percent per millisecond. */
  rate: number;
  observedMs: number;
  resetMs: number;
  early: boolean;
}

function forecast(input: PaceInput, now: number): QuotaPace {
  const { used, elapsed, rate, observedMs, resetMs, early } = input;
  const base = { used, elapsed, resetMs };
  if (used >= 100) return { ...base, projected: 100, runOutMs: null, status: 'exhausted' };
  if (early) return { ...base, projected: used, runOutMs: null, status: 'early' };

  const projected = used + rate * (resetMs - observedMs);
  if (projected <= 100) return { ...base, projected, runOutMs: null, status: 'lasts' };
  return {
    ...base,
    projected: 100,
    runOutMs: Math.max(now, observedMs + (100 - used) / rate),
    status: 'runs-out',
  };
}

function paceInput({ lane, observedMs }: QuotaPaceReading, now: number): PaceInput | null {
  const { anchorMs, periodHours, remaining } = lane;
  // A reset that already passed means the loaded usage belongs to an older window.
  if (anchorMs === null || !periodHours || remaining === null || anchorMs <= now) return null;

  const periodMs = periodHours * HOUR_MS;
  const elapsedMs = Math.max(0, observedMs - (anchorMs - periodMs));
  const elapsed = (elapsedMs / periodMs) * 100;
  const used = 100 - remaining;
  return {
    used,
    elapsed,
    rate: elapsedMs > 0 ? used / elapsedMs : 0,
    observedMs,
    resetMs: anchorMs,
    early: elapsed < MIN_ELAPSED_PERCENT,
  };
}

/** Accounts share a pool when the proxy can fail over between them. */
function poolKey({ provider, groupName, name, periodHours }: TimelineLane): string {
  return JSON.stringify([
    provider,
    groupName ?? '',
    Math.round(periodHours ?? 0),
    // Plugin credentials share one provider type but can belong to unrelated services.
    provider === 'plugin' ? name : '',
  ]);
}

/**
 * Group readings into pools and forecast each pool and account.
 *
 * A pool is forecast up to its earliest reset, because that is when capacity comes back.
 * ponytail: accounts count equally; weight them by plan size if mixed plans need it.
 */
export function buildQuotaPace(
  readings: readonly QuotaPaceReading[],
  now: number
): QuotaPacePool[] {
  const groups = new Map<string, { lane: TimelineLane; input: PaceInput }[]>();
  const withoutData: TimelineLane[] = [];
  for (const reading of readings) {
    const { lane } = reading;
    const input = paceInput(reading, now);
    if (!input) {
      withoutData.push(lane);
      continue;
    }
    const key = poolKey(lane);
    const members = groups.get(key);
    if (members) members.push({ lane, input });
    else groups.set(key, [{ lane, input }]);
  }

  return [...groups].map(([key, members]) => {
    const { provider, groupName } = members[0].lane;
    const missing =
      provider === 'plugin'
        ? 0
        : withoutData.filter(
            (lane) =>
              lane.provider === provider && (!lane.groupName || lane.groupName === groupName)
          ).length;

    const inputs = members.map(({ input }) => input);
    const mean = (values: number[]) =>
      values.reduce((sum, value) => sum + value, 0) / values.length;
    // A window that just opened has no reliable rate yet; assume it matches the others.
    const settled = inputs.filter((input) => !input.early);
    const pace = forecast(
      {
        used: mean(inputs.map((input) => input.used)),
        elapsed: mean(inputs.map((input) => input.elapsed)),
        rate: mean((settled.length > 0 ? settled : inputs).map((input) => input.rate)),
        observedMs: mean(inputs.map((input) => input.observedMs)),
        resetMs: Math.min(...inputs.map((input) => input.resetMs)),
        early: settled.length === 0,
      },
      now
    );
    const short = pace.status === 'runs-out' || pace.status === 'exhausted';

    return {
      key,
      missing,
      accounts: members.map(({ lane, input }) => ({ lane, pace: forecast(input, now) })),
      pace:
        missing > 0 && short
          ? { ...pace, projected: pace.used, runOutMs: null, status: 'unknown' as const }
          : pace,
    };
  });
}
