import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import '../src/i18n/index';
import { QuotaPace } from '../src/features/quota/components/QuotaPace';
import { buildQuotaPace } from '../src/features/quota/quotaPaceModel';
import { DAY_MS } from '../src/features/quota/quotaTimelineModel';
import type { TimelineLane } from '../src/features/quota/quotaTimelineModel';

const now = new Date(2026, 6, 29, 12).getTime();

/** A 7-day lane that opened `elapsedDays` ago with `used` percent consumed. */
const lane = (used: number, elapsedDays: number, extra: Partial<TimelineLane> = {}) => ({
  name: `${used}-${elapsedDays}`,
  displayName: 'account',
  provider: 'claude' as const,
  anchorMs: now + (7 - elapsedDays) * DAY_MS,
  periodHours: 168,
  remaining: 100 - used,
  limits: [],
  resetCredits: [],
  ...extra,
});
const poolsOf = (lanes: TimelineLane[], observedMs = now, at = now) =>
  buildQuotaPace(
    lanes.map((item) => ({ lane: item, observedMs })),
    at
  );
const paceOf = (...lanes: TimelineLane[]) => poolsOf(lanes)[0].pace;

describe('quota pace', () => {
  test('lasts when usage trails elapsed time', () => {
    const pace = paceOf(lane(20, 3.5));
    expect(pace.status).toBe('lasts');
    expect(pace.projected).toBeCloseTo(40);
    expect(pace.runOutMs).toBeNull();
  });

  test('reports when the quota runs out ahead of the reset', () => {
    const pace = paceOf(lane(50, 2));
    expect(pace.status).toBe('runs-out');
    expect(pace.runOutMs).toBeCloseTo(now + 2 * DAY_MS);
    expect(pace.projected).toBe(100);
  });

  test('separates used up, too early and unused windows', () => {
    expect(paceOf(lane(100, 2)).status).toBe('exhausted');
    expect(paceOf(lane(3, 0.1)).status).toBe('early');
    expect(paceOf(lane(0, 2)).status).toBe('lasts');
  });

  test('ignores lanes without current usage', () => {
    expect(
      poolsOf([lane(20, 8), lane(20, 1, { remaining: null }), lane(20, 1, { anchorMs: null })])
    ).toEqual([]);
  });

  test('pools accounts of one provider up to the earliest reset', () => {
    const [pool] = poolsOf([lane(60, 3), lane(10, 2)]);
    expect(pool.accounts.map((account) => account.pace.status)).toEqual(['runs-out', 'lasts']);
    expect(pool.pace.used).toBe(35);
    expect(pool.pace.resetMs).toBe(now + 4 * DAY_MS);
    // Combined demand is 20 + 5 percent a day, so 12.5 on average over four days.
    expect(pool.pace.projected).toBeCloseTo(85);
    expect(pool.pace.status).toBe('lasts');
  });

  test('keeps independent quota groups apart', () => {
    const groups = ['Gemini', 'Claude and GPT'].map((groupName) =>
      lane(20, 2, { provider: 'antigravity', groupName })
    );
    expect(poolsOf(groups)).toHaveLength(2);
  });

  test('an ageing reading does not look like slower usage', () => {
    const fresh = paceOf(lane(50, 2));
    const [aged] = poolsOf([lane(50, 2)], now, now + 1.5 * DAY_MS);
    expect(aged.pace.status).toBe('runs-out');
    expect(aged.pace.runOutMs).toBe(fresh.runOutMs);
  });

  test('withholds a bad pool verdict while an account has no current data', () => {
    const [pool] = poolsOf([lane(100, 3), lane(50, 8)]);
    expect(pool.missing).toBe(1);
    expect(pool.pace.status).toBe('unknown');
    expect(pool.accounts[0].pace.status).toBe('exhausted');
    // Known capacity that already suffices stays a valid verdict.
    expect(poolsOf([lane(10, 3), lane(50, 8)])[0].pace.status).toBe('lasts');
  });

  test('a freshly reset account does not hide the pool forecast', () => {
    const [pool] = poolsOf([lane(90, 3), lane(1, 0.1)]);
    expect(pool.accounts[1].pace.status).toBe('early');
    // 45.5% used on average, 30% a day assumed for both, four days to the first reset.
    expect(pool.pace.status).toBe('runs-out');
  });

  test('never pools plugin credentials or different window lengths', () => {
    const plugin = (name: string) => lane(20, 2, { provider: 'plugin', name });
    expect(poolsOf([plugin('a'), plugin('b')])).toHaveLength(2);
    expect(poolsOf([lane(20, 2), lane(20, 2, { periodHours: 720 })])).toHaveLength(2);
  });

  test('renders one row per account plus the pool, and nothing without data', () => {
    const entries = ['a.json', 'b.json'].map((name) => ({
      file: { name, type: 'claude' },
      type: 'claude' as const,
    }));
    const props = { entries, displayNameFor: (name: string) => name, now };
    const markup = renderToStaticMarkup(
      createElement(QuotaPace, {
        ...props,
        quotaFor: () => ({
          status: 'success' as const,
          windows: [
            {
              id: 'seven-day',
              label: '7-day',
              usedPercent: 50,
              resetAtMs: now + 5 * DAY_MS,
              periodHours: 168,
            },
          ],
        }),
      })
    );
    expect(markup.match(/data-status="runs-out"/g)).toHaveLength(3);
    expect(
      renderToStaticMarkup(createElement(QuotaPace, { ...props, quotaFor: () => undefined }))
    ).toBe('');
  });
});
