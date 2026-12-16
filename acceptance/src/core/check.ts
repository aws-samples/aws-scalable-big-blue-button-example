// The result of one check of the suite, and the tiers.

export type Tier = 'smoke' | 'full' | 'load';
export type Status = 'pass' | 'fail' | 'skip' | 'error';

export interface CheckResult {
  id: string;
  title: string;
  tier: Tier;
  status: Status;
  /** Why it failed, was skipped or erred; for a pass, optional. */
  reason?: string;
  measurements?: Record<string, string | number | boolean>;
  /** File names in the report folder (screenshots, statistics). */
  evidence?: string[];
}

const ORDER: Record<Tier, number> = { smoke: 0, full: 1, load: 2 };

/** Whether a check of tier `check` runs in a run of tier `run` (smoke runs smoke checks, full runs smoke and full, ...). */
export const inTier = (check: Tier, run: Tier): boolean => ORDER[check] <= ORDER[run];

export const result = (id: string, title: string, tier: Tier, status: Status, reason?: string, measurements?: CheckResult['measurements']): CheckResult => ({
  id,
  title,
  tier,
  status,
  ...(reason ? { reason } : {}),
  ...(measurements ? { measurements } : {}),
});

/** A check that threw: status error with the first line of its message. */
export const errored = (id: string, title: string, tier: Tier, e: unknown): CheckResult => result(id, title, tier, 'error', String((e as Error)?.message ?? e).split('\n')[0].slice(0, 300));
