// OBS-1: the alarms whose names start with observability.alarmPrefix exist in the expected count, each has an
// alarm action, and each is OK when it is read; the dashboard exists. It is read at the end of the run, after the
// recording wait, so an alarm the run itself set off shows here. INSUFFICIENT_DATA is not OK: an alarm on a metric that
// never arrives stays in it. One exception (landing S1-06k, REC-2): an absence alarm (missing data is missing, and it
// notifies as INSUFFICIENT_DATA, like scaler-retention-missing) that has been INSUFFICIENT_DATA since it was created,
// less than its own evaluation range (period x periods) ago, waits for its first data point and passes, named in the
// reason: the alarm itself calls no data a fault only after that range, and the nightly retention run writes its first
// point up to a day after a deploy. The alarms must belong to aws.account (their ARNs), so credentials of another
// account cannot judge a deployment of the same name there. AWS reads only (DescribeAlarms, DescribeAlarmHistory of the
// absence alarms in INSUFFICIENT_DATA, GetDashboard).
import type { CompositeAlarm, MetricAlarm } from '@aws-sdk/client-cloudwatch';
import { type CheckResult, result } from '../core/check.ts';
import { foreignArns, type Target } from '../core/target.ts';

export interface Alarm {
  name: string;
  state: string;
  actions: number;
  arn?: string;
  /** An absence alarm (missing data is missing, an INSUFFICIENT_DATA action): its evaluation range in seconds. */
  absenceRange?: number;
  /** When the alarm was created, only if its history since then holds no state change (createdUnchanged). */
  createdUnchanged?: string;
}

export interface HistoryItem {
  type?: string;
  summary?: string;
  timestamp?: Date;
}

/**
 * Pure. The creation time of the newest alarm of that name in its history (a stage deployed again reuses the name, and
 * the history keeps the deleted alarm's items), if no state change follows it; else undefined.
 */
export function createdUnchanged(items: HistoryItem[]): string | undefined {
  const created = items.filter((i) => i.type === 'ConfigurationUpdate' && / created$/.test(i.summary ?? '') && i.timestamp).map((i) => i.timestamp!.getTime());
  if (!created.length) return undefined;
  const at = Math.max(...created);
  return items.some((i) => i.type === 'StateUpdate' && (i.timestamp?.getTime() ?? Infinity) >= at) ? undefined : new Date(at).toISOString();
}

/** Pure. The evaluation range in seconds of an absence alarm in INSUFFICIENT_DATA (missing data is missing, an INSUFFICIENT_DATA action); else undefined. */
export function absenceRange(a: Pick<MetricAlarm, 'StateValue' | 'TreatMissingData' | 'InsufficientDataActions' | 'Period' | 'EvaluationPeriods'>): number | undefined {
  const range = (a.Period ?? 0) * (a.EvaluationPeriods ?? 0);
  return a.StateValue === 'INSUFFICIENT_DATA' && a.TreatMissingData === 'missing' && a.InsufficientDataActions?.length && range > 0 ? range : undefined;
}

/** Pure. An absence alarm that has had no data since its creation, less than its evaluation range ago. */
export const waitsForFirstData = (a: Alarm, now: number): boolean =>
  a.state === 'INSUFFICIENT_DATA' && a.absenceRange !== undefined && a.createdUnchanged !== undefined && now - Date.parse(a.createdUnchanged) < a.absenceRange * 1000;

/** Pure. */
export function judgeObservability(alarms: Alarm[], want: number | undefined, dashboard: { name: string; exists: boolean } | undefined, account?: string, now = Date.now()): CheckResult {
  const problems: string[] = [];
  const waiting = alarms.filter((a) => waitsForFirstData(a, now)).map((a) => `${a.name} (INSUFFICIENT_DATA since its creation ${a.createdUnchanged})`);
  const notOk = alarms.filter((a) => a.state !== 'OK' && !waitsForFirstData(a, now)).map((a) => `${a.name} (${a.state})`);
  const noAction = alarms.filter((a) => a.actions === 0).map((a) => a.name);
  const foreign = account ? foreignArns(alarms.map((a) => a.arn), account) : 0;
  if (foreign) problems.push(`${foreign} alarms do not name aws.account in their ARN`);
  if (want !== undefined && alarms.length !== want) problems.push(`${alarms.length} alarms with the prefix, want ${want}`);
  if (!alarms.length) problems.push('no alarm with the prefix');
  if (noAction.length) problems.push(`without an action: ${noAction.join(', ')}`);
  if (notOk.length) problems.push(`not OK: ${notOk.join(', ')}`);
  if (dashboard && !dashboard.exists) problems.push(`dashboard ${dashboard.name} does not exist`);
  const m: Record<string, string | number | boolean> = {
    alarms: alarms.length,
    'in ALARM': alarms.filter((a) => a.state === 'ALARM').length,
    'insufficient data': alarms.filter((a) => a.state === 'INSUFFICIENT_DATA').length,
    'waiting for first data': waiting.length,
    'without action': noAction.length,
  };
  if (dashboard) m.dashboard = dashboard.exists;
  const notes = waiting.length ? [`waiting for the first data point: ${waiting.join(', ')}`] : [];
  return result('OBS-1', 'alarms and dashboard', 'full', problems.length ? 'fail' : 'pass', [...problems, ...notes].join('; ') || undefined, m);
}

export async function observabilityCheck(target: Target): Promise<CheckResult> {
  const o = target.observability;
  if (!target.aws || !o?.alarmPrefix) return result('OBS-1', 'alarms and dashboard', 'full', 'skip', 'no aws or no observability.alarmPrefix in the target');
  const { CloudWatchClient, DescribeAlarmHistoryCommand, DescribeAlarmsCommand, GetDashboardCommand } = await import('@aws-sdk/client-cloudwatch');
  const cw = new CloudWatchClient({ region: target.aws.region });
  const alarms: Alarm[] = [];
  const base = (a: CompositeAlarm | MetricAlarm): Alarm => ({ name: a.AlarmName ?? '', state: a.StateValue ?? '', actions: a.AlarmActions?.length ?? 0, arn: a.AlarmArn });
  let NextToken: string | undefined;
  do {
    const r = await cw.send(new DescribeAlarmsCommand({ AlarmNamePrefix: o.alarmPrefix, AlarmTypes: ['MetricAlarm', 'CompositeAlarm'], NextToken }));
    for (const a of r.MetricAlarms ?? []) alarms.push({ ...base(a), absenceRange: absenceRange(a) });
    for (const a of r.CompositeAlarms ?? []) alarms.push(base(a));
    NextToken = r.NextToken;
  } while (NextToken);
  // Only the absence alarms in INSUFFICIENT_DATA, and only their history of the last evaluation range: a creation
  // older than that is no wait.
  const now = Date.now();
  for (const a of alarms.filter((x) => x.absenceRange !== undefined)) {
    const items: HistoryItem[] = [];
    let token: string | undefined;
    do {
      const h = await cw.send(new DescribeAlarmHistoryCommand({ AlarmName: a.name, StartDate: new Date(now - a.absenceRange! * 1000), EndDate: new Date(now), NextToken: token }));
      for (const i of h.AlarmHistoryItems ?? []) items.push({ type: i.HistoryItemType, summary: i.HistorySummary, timestamp: i.Timestamp });
      token = h.NextToken;
    } while (token);
    a.createdUnchanged = createdUnchanged(items);
  }
  let dashboard: { name: string; exists: boolean } | undefined;
  if (o.dashboard) {
    const exists = await cw.send(new GetDashboardCommand({ DashboardName: o.dashboard })).then(
      () => true,
      (e: Error) => (e.name === 'ResourceNotFound' || e.name === 'ResourceNotFoundException' ? false : Promise.reject(e)),
    );
    dashboard = { name: o.dashboard, exists };
  }
  return judgeObservability(alarms, o.alarmCount, dashboard, target.aws.account, now);
}
