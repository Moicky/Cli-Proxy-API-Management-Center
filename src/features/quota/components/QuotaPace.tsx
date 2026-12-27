/**
 * Quota pace: used quota against elapsed time, per provider, with a forecast.
 * The maths lives in quotaPaceModel.ts.
 */

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { InfoTip } from '@/components/ui/Tooltip';
import { useNow } from '@/hooks/useNow';
import { useQuotaStore } from '@/stores/useQuotaStore';
import { getTypeLabel } from '@/features/authFiles/constants.ts';
import { formatRelativeInstant } from '@/utils/quota';
import { getQuotaCacheKey, getQuotaDisplayName } from '@/utils/quota/identity';
import type { QuotaFileEntry } from '../logic';
import type { QuotaCardState } from '../providers';
import { resolveAntigravityGroupLabelKey } from '../providers/antigravity/labels';
import { buildQuotaPace } from '../quotaPaceModel';
import type { QuotaPace as Pace } from '../quotaPaceModel';
import { buildTimelineLanes } from '../quotaTimelineModel';
import styles from './QuotaPace.module.scss';

/**
 * When each quota state entered the store. Only some providers report a load time themselves.
 * The store lives in memory only, so a state object's first appearance is its load time.
 */
const observedAt = new WeakMap<object, number>();
useQuotaStore.subscribe((state) => {
  const loadedMs = Date.now();
  for (const quotas of [
    state.antigravityQuota,
    state.claudeQuota,
    state.codexQuota,
    state.devinQuota,
    state.kimiQuota,
    state.metaQuota,
    state.pluginQuota,
    state.xaiQuota,
  ]) {
    for (const quota of Object.values(quotas)) {
      if (!observedAt.has(quota)) observedAt.set(quota, loadedMs);
    }
  }
});

const formatPeriod = (hours: number) =>
  hours < 24 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`;

export interface QuotaPaceProps {
  entries: QuotaFileEntry[];
  quotaFor: (entry: QuotaFileEntry) => QuotaCardState | undefined;
  displayNameFor: (name: string) => string;
  /** Injectable for tests; defaults to the shared clock. */
  now?: number;
}

export function QuotaPace({ entries, quotaFor, displayNameFor, now: nowProp }: QuotaPaceProps) {
  const { t } = useTranslation();
  const tick = useNow(nowProp === undefined);
  const now = nowProp ?? tick;

  const pools = useMemo(
    () =>
      buildQuotaPace(
        entries.flatMap((entry) => {
          // Disabled credentials take no traffic, so they cannot carry a pool.
          if (entry.file.disabled) return [];
          const quota = quotaFor(entry);
          const observedMs = (quota && observedAt.get(quota)) ?? now;
          return buildTimelineLanes(
            {
              name: getQuotaCacheKey(entry.file),
              displayName:
                entry.type === 'devin'
                  ? getQuotaDisplayName(entry.file)
                  : displayNameFor(entry.file.name),
              provider: entry.type,
              quota,
            },
            (label) => {
              const key = resolveAntigravityGroupLabelKey(label);
              return key ? t(`antigravity_quota.${key}`, { defaultValue: label }) : label;
            }
          ).map((lane) => ({ lane, observedMs }));
        }),
        now
      ),
    [entries, quotaFor, displayNameFor, now, t]
  );

  if (pools.length === 0) return null;

  const title = t('quota_management.pace_title');

  return (
    <section className={styles.section}>
      <div className={styles.titleRow}>
        <h2 className={styles.title}>{title}</h2>
        <InfoTip content={t('quota_management.pace_note')} label={title} />
      </div>

      <div className={styles.panel}>
        {pools.map(({ key, accounts, missing, pace }) => {
          const { lane } = accounts[0];
          const label = getTypeLabel(t, lane.provider);
          const name = lane.groupName ? `${label} · ${lane.groupName}` : label;
          const total = accounts.length + missing;
          const pooled = total > 1;
          const detail = !pooled
            ? (lane.accountName ?? lane.displayName)
            : missing > 0
              ? t('quota_management.pace_accounts_partial', { known: accounts.length, total })
              : t('quota_management.pace_accounts', { total });
          return (
            <div key={key} className={styles.pool}>
              <PaceRow
                name={name}
                detail={`${formatPeriod(lane.periodHours ?? 0)} · ${detail}`}
                pace={pace}
                now={now}
                pooled={pooled}
              />
              {pooled &&
                accounts.map((account) => (
                  <PaceRow
                    key={account.lane.name}
                    name={account.lane.accountName ?? account.lane.displayName}
                    pace={account.pace}
                    now={now}
                    nested
                  />
                ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

interface PaceRowProps {
  name: string;
  detail?: string;
  pace: Pace;
  now: number;
  pooled?: boolean;
  nested?: boolean;
}

function PaceRow({ name, detail, pace, now, pooled = false, nested = false }: PaceRowProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const formatInstant = (ms: number) =>
    new Date(ms).toLocaleString(locale, {
      weekday: 'short',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });

  const used = Math.round(pace.used);
  const elapsed = Math.round(pace.elapsed);
  const verdict = {
    lasts: () => t('quota_management.pace_lasts', { percent: Math.round(pace.projected) }),
    'runs-out': () =>
      t('quota_management.pace_runs_out', { time: formatInstant(pace.runOutMs ?? now) }),
    exhausted: () => t('quota_management.pace_exhausted'),
    early: () => t('quota_management.pace_early'),
    unknown: () => t('quota_management.pace_unknown'),
  }[pace.status]();
  const reset = t(pooled ? 'quota_management.pace_next_reset' : 'quota_management.pace_resets', {
    time: formatInstant(pace.resetMs),
    relative: formatRelativeInstant(pace.resetMs, now, locale),
  });
  const usage = t('quota_management.pace_usage', { used, elapsed });

  return (
    <div className={`${styles.row} ${nested ? styles.nested : ''}`} data-status={pace.status}>
      <div className={styles.identity}>
        <span className={styles.name} title={name}>
          {name}
        </span>
        {detail && (
          <span className={styles.detail} title={detail}>
            {detail}
          </span>
        )}
      </div>

      <div className={styles.meter}>
        <div className={styles.bar} role="img" aria-label={`${name}: ${usage}`}>
          <span className={styles.projected} style={{ width: `${pace.projected}%` }} />
          <span className={styles.used} style={{ width: `${pace.used}%` }} />
          <span className={styles.now} style={{ left: `${pace.elapsed}%` }} />
        </div>
        <span className={styles.detail}>{usage}</span>
      </div>

      <div className={styles.outcome}>
        <span className={styles.verdict}>{verdict}</span>
        <span className={styles.detail}>{reset}</span>
      </div>
    </div>
  );
}
