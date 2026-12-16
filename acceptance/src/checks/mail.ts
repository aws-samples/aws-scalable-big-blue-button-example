// MAIL-1, opt-in (--allow mail, and features.mail in the target): one password-reset mail to the Greenlight
// administrator, asked for through Greenlight's own reset form API without sign-in; the proof is SES's account metric
// Delivery in the region of the target. The reset link in the mail is never used: the password stays as it is.
import type { Browser } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';
import { glApi } from '../core/greenlight.ts';

const ID = 'MAIL-1';
const TITLE = 'e-mail: a password-reset mail is delivered';
export const METRICS = ['Send', 'Delivery', 'Bounce', 'Complaint', 'Reject'] as const;
export type Metric = (typeof METRICS)[number];
export type Series = Partial<Record<Metric, { t: number; v: number }[]>>;
export const LIMIT_MS = 5 * 60_000;

/**
 * Pure: the verdict from SES's one-minute sums since the minute before the request. The metrics are account-wide in
 * the region, so exactly one Send must fall into the window: none means the delivery is another mail, more cannot be
 * told apart. A bounce or reject is a failed delivery, and a delivery counts only within the limit.
 */
export function judgeMail(s: Series, requestedAt: number, limitMs = LIMIT_MS): CheckResult {
  const inWindow = (m: Metric) => (s[m] ?? []).filter((p) => p.t >= requestedAt - 60_000 && p.t <= requestedAt + limitMs).reduce((n, p) => n + p.v, 0);
  const n = Object.fromEntries(METRICS.map((m) => [m, inWindow(m)])) as Record<Metric, number>;
  const m = Object.fromEntries(METRICS.map((k) => [`SES ${k}`, n[k]]));
  const problems = [
    ...(n.Send > 1 ? [`SES counted ${n.Send} sends in the window: the mail cannot be told from other mail of the account`] : []),
    ...(n.Send < 1 ? ['SES counted no send in the window: a delivery would be another mail of the account'] : []),
    ...(n.Bounce || n.Reject ? [`SES counted ${n.Bounce} bounce(s) and ${n.Reject} reject(s)`] : []),
    ...(n.Delivery < 1 ? [`no SES delivery within ${limitMs / 60_000} min (sends ${n.Send})`] : []),
  ];
  return result(ID, TITLE, 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export interface MailOptions {
  browser: Browser;
  origin: string;
  email: string;
  region: string;
  log: (m: string) => void;
  limitMs?: number;
  pollMs?: number;
}

export async function mailCheck(o: MailOptions): Promise<CheckResult> {
  const limitMs = o.limitMs ?? LIMIT_MS;
  const { CloudWatchClient, GetMetricDataCommand } = await import('@aws-sdk/client-cloudwatch');
  const cw = new CloudWatchClient({ region: o.region });
  // A context of its own: the reset form is for a signed-out user.
  const ctx = await o.browser.newContext();
  let requestedAt: number;
  try {
    const page = await ctx.newPage();
    await page.goto(`${o.origin}/`);
    requestedAt = Date.now();
    const r = await glApi(page, 'POST', 'reset_password.json', { user: { email: o.email } });
    if (r.status !== 200) return result(ID, TITLE, 'full', 'fail', `Greenlight's reset request answered HTTP ${r.status}`);
  } finally {
    await ctx.close();
  }
  o.log('MAIL-1: reset mail requested; waiting for SES Delivery (CloudWatch metrics come a few minutes late)');
  // The metrics of the window may arrive after it: read until a delivery shows, at most twice the limit.
  let verdict = judgeMail({}, requestedAt, limitMs);
  while (Date.now() - requestedAt <= 2 * limitMs) {
    await new Promise((r) => setTimeout(r, o.pollMs ?? 60_000));
    const end = new Date();
    const data = await cw.send(new GetMetricDataCommand({
      StartTime: new Date(requestedAt - 120_000),
      EndTime: end,
      MetricDataQueries: METRICS.map((name, i) => ({ Id: `m${i}`, MetricStat: { Metric: { Namespace: 'AWS/SES', MetricName: name }, Period: 60, Stat: 'Sum' } })),
    }));
    const series: Series = {};
    (data.MetricDataResults ?? []).forEach((r) => {
      const name = METRICS[Number((r.Id ?? 'm-1').slice(1))];
      if (name) series[name] = (r.Timestamps ?? []).map((t, k) => ({ t: t.getTime(), v: r.Values?.[k] ?? 0 }));
    });
    verdict = judgeMail(series, requestedAt, limitMs);
    if (verdict.status === 'pass' || (verdict.measurements?.['SES Bounce'] ?? 0) || (verdict.measurements?.['SES Reject'] ?? 0)) break;
  }
  return verdict;
}
