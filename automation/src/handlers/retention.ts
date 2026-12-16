import { PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { PublishCommand } from '@aws-sdk/client-sns';
import { parseDeleted, parseRecordingList } from '../bbb.ts';
import { pool, scaleliteBase } from '../observe.ts';
import { confirmDeleted, FILES_MAX_PER_RUN, shortId } from '../recording-files.ts';
import { DAY_MS, recordingsStored, selectExpired } from '../retention.ts';
import type { RecordingSummary, RetentionSettings } from '../retention.ts';
import { deleteRecordingRequest, getDeletedRecordingRequest, getRecordingsRequest, RECORD_ID_PREFIXES, subPrefixes } from '../scalelite.ts';
import { tooLargeOrSlow } from '../probe.ts';
import type { DeleteAnswer, ListAnswer } from './recording-files.ts';
import { probeInvoker, secret } from './scaler.ts';
import type { ScalerDeps } from './scaler.ts';

/**
 * The retention run: once a night from its own schedule, with the input {"mode":"retention"},
 * it deletes the recordings older than bbb.recordingRetentionDays through Scalelite's deleteRecordings. A function of
 * its own, not the scaler's: it touches no meeting, no host and no Scalelite server. Its role cannot reach Auto
 * Scaling, and its probe (PROBE_CALLS=retention) fetches only getRecordings and deleteRecordings. A failure here never
 * holds up the scaler's minute run, which keeps its reserved concurrency of 1 for itself.
 *
 * - Lists through the probe, one getRecordings per first hex digit of the recording ID, two at a time; a slice whose
 *   answer is above the probe's MAX_BYTES or not there within its TIMEOUT_MS is listed again as its 16 sub-prefixes,
 *   recursively. Any other failure of a slice is an error, the others go on; no listing call
 *   starts inside the files step's reserve. shortcut: the 256 two-digit slices hold about 120,000 recordings of
 *   2 KB at 1 MiB per answer (256 × 512 = 131,072, less the spread between slices); beyond that the 4,096 three-digit
 *   calls may not fit into one night: then
 *   raise the retention probe's MAX_BYTES (Lambda answers up to 6 MB) after measuring Scalelite's time per recording.
 * - selectExpired() decides (src/retention.ts). When more are due than maxPerRun, nothing is deleted and the topic
 *   gets one message; maxPerRun 0 always only reports.
 * - Deletes one recording per call, two at a time; a failed one is an error, the others go on. A recording already
 *   gone (notFound) is no error: a second run deletes nothing more.
 * - Metrics in METRIC_NAMESPACE with dimension Stage: RecordingsExpired, RecordingsDeleted, RecordingFilesDeleted,
 *   RecordingFilesLeft, RecordingFileErrors, RetentionErrors. RecordingsStored, the recordings Scalelite
 *   still lists after the deletions (src/retention.ts recordingsStored), only when every slice of the listing answered;
 *   the operator sets bbb.recordingsDeleted after nights with 0 (cdk/README.md, Turning recording off).
 * - After the deletions: the files Scalelite 1.8.7 leaves on EFS (it removes only the published copy). The
 *   recording files function (FILES_FUNCTION, inside the VPC, no way to Scalelite) lists the record ids with a directory
 *   under /recordings/unpublished unchanged for a day (FILES_WAIT_MS); this run leaves out those its own listing showed
 *   published or unpublished and not due, asks Scalelite for each of the rest (at most FILES_MAX_PER_RUN, oldest
 *   first), through its probe, whether it is deleted (getRecordings, one ID, state=deleted); the confirmed ones go back
 *   to the function, which removes their directories. Not bbb.recordingRetentionDays, so the files of a
 *   recording a user deletes go within a night or two. RecordingFilesLeft counts confirmed recordings whose files are
 *   still there after the run (time, an error, or maxPerRun 0, which only reports).
 * - Any error fails the run after the metrics, so that the function's Errors alarm sees it; the next night repeats.
 * - The log names recording IDs and end dates, never a name or metadata; the files step only shortened IDs.
 */

export const RETENTION_ENV = {
  STAGE: 'the stage (config file name): the metrics\' Stage dimension and the subject of a message',
  DOMAIN: 'config domain: Scalelite at scalelite.<domain>',
  PROBE_FUNCTION: 'name or ARN of the retention probe (PROBE_CALLS=retention)',
  FILES_FUNCTION: 'name or ARN of the recording files function (landing B12b: the EFS directory of unpublished recordings)',
  SCALELITE_SECRET_ARN: "ARN of Scalelite's LOADBALANCER_SECRET (a plain string secret)",
  TOPIC_ARN: 'SNS topic for a held run (more recordings due than maxPerRun, or maxPerRun 0)',
  METRIC_NAMESPACE: 'CloudWatch namespace of the metrics (BBB/Cluster)',
  RETENTION_PARAMS: 'JSON: {"days": config bbb.recordingRetentionDays, "maxPerRun": config bbb.recordingRetentionMaxPerRun}',
} as const;
export type RetentionEnv = { readonly [K in keyof typeof RETENTION_ENV]: string };

/** The schedule's input; any other event is refused. */
export const RETENTION_INPUT = { mode: 'retention' } as const;
/** Probe calls in flight at once; the retention probe's reserved concurrency equals it. */
export const RETENTION_PARALLEL = 2;
/** No new step starts with less time left: one probe call takes at most its function's 15 s. */
export const RETENTION_MARGIN_MS = 20_000;
/** What the deletions leave for the files step (list, checks, removal) of a 15-minute run. */
export const FILES_RESERVE_MS = 300_000;
/** The files step's calls: the listing gets at most a minute, the removal at most 4 minutes, and none starts below 30 s. */
export const FILES_LIST_BUDGET_MS = 60_000;
export const FILES_DELETE_BUDGET_MS = 240_000;
export const FILES_MIN_MS = 30_000;
/** Bounds of the two settings, as in config/schema.json. */
export const RETENTION_BOUNDS = { days: [1, 3653], maxPerRun: [0, 1000] } as const;

export function retentionSettings(env: Readonly<Record<string, string | undefined>>): { env: RetentionEnv; params: RetentionSettings } {
  const missing = Object.keys(RETENTION_ENV).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`retention environment: ${missing.join(', ')} missing`);
  let params: Record<string, unknown>;
  try {
    params = JSON.parse(env.RETENTION_PARAMS!);
  } catch {
    throw new Error('retention environment: RETENTION_PARAMS is not JSON');
  }
  const problems = Object.entries(RETENTION_BOUNDS).filter(([k, [lo, hi]]) => !Number.isInteger(params?.[k]) || (params[k] as number) < lo || (params[k] as number) > hi)
    .map(([k, [lo, hi]]) => `${k} must be a whole number from ${lo} to ${hi}`);
  if (problems.length > 0) throw new Error(`retention environment: RETENTION_PARAMS: ${problems.join('; ')}`);
  return {
    env: Object.fromEntries(Object.keys(RETENTION_ENV).map((k) => [k, env[k]!])) as RetentionEnv,
    params: { days: params.days as number, maxPerRun: params.maxPerRun as number },
  };
}

export interface RetentionDeps {
  readonly cloudwatch: { send(command: PutMetricDataCommand): Promise<unknown> };
  readonly sns: { send(command: PublishCommand): Promise<unknown> };
  readonly secrets: ScalerDeps['secrets'];
  readonly lambda: ScalerDeps['lambda'];
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export interface FilesResult {
  /** Record ids with a directory unchanged for a day that this run's listing did not show alive: checked at Scalelite (at most FILES_MAX_PER_RUN). */
  readonly candidates: number;
  /** Of those, the ones Scalelite listed as deleted in this run. */
  readonly confirmed: number;
  /** Confirmed recordings whose directories are gone now. */
  readonly removed: number;
  /** Confirmed recordings whose files are still on EFS after this run. */
  readonly left: number;
}

export interface RetentionResult {
  readonly listed: number;
  readonly expired: number;
  readonly deleted: number;
  readonly gone: number;
  readonly held: boolean;
  readonly undated: number;
  /** Due recordings left for the next night because the time ran out. */
  readonly left: number;
  /** Recordings Scalelite still lists after the deletions; undefined when the listing was incomplete. */
  readonly stored: number | undefined;
  /** The files of deleted recordings on EFS. */
  readonly files: FilesResult;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Calls the recording files function synchronously; its error becomes an error here. */
async function filesCall<T>(lambda: RetentionDeps['lambda'], functionName: string, event: Record<string, unknown>): Promise<T> {
  const answer = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: 'RequestResponse', Payload: new TextEncoder().encode(JSON.stringify(event)) }));
  const payload = answer.Payload ? new TextDecoder().decode(answer.Payload) : '';
  if (answer.FunctionError) {
    let message = answer.FunctionError;
    try {
      message = (JSON.parse(payload) as { errorMessage?: string }).errorMessage ?? message;
    } catch { /* keep the error kind */ }
    throw new Error(message);
  }
  return JSON.parse(payload) as T;
}

export async function runRetention(event: unknown, remainingMs: () => number, settings: { env: RetentionEnv; params: RetentionSettings }, deps: RetentionDeps): Promise<RetentionResult> {
  const { env, params } = settings;
  if ((event as { mode?: unknown } | null)?.mode !== RETENTION_INPUT.mode) throw new Error('retention: started without {"mode":"retention"}; nothing done');
  const probe = probeInvoker(deps.lambda, env.PROBE_FUNCTION);
  const scaleliteSecret = await secret(deps, env.SCALELITE_SECRET_ARN);
  const base = scaleliteBase(env.DOMAIN);
  const errors: string[] = [];
  let listingComplete = true;

  // A slice whose answer is too large or too slow for the probe is listed again as its 16
  // sub-prefixes, level by level, until every slice answered, one failed otherwise, or the time ran out. Any slice that
  // is not listed makes the listing incomplete: then RecordingsStored is not written and the run fails.
  const listed: RecordingSummary[] = [];
  let level = RECORD_ID_PREFIXES;
  let split = 0;
  let unlisted = 0;
  while (level.length > 0) {
    const next: string[] = [];
    await pool(level, RETENTION_PARALLEL, async (prefix) => {
      if (remainingMs() < RETENTION_MARGIN_MS + FILES_RESERVE_MS) {
        unlisted++;
        return;
      }
      try {
        const answer = await probe(getRecordingsRequest(base, scaleliteSecret, prefix));
        if (answer.status !== 200) throw new Error(`HTTP ${answer.status}`);
        listed.push(...parseRecordingList(answer.body));
      } catch (e) {
        const message = (e as Error).message;
        const smaller = tooLargeOrSlow(message) ? subPrefixes(prefix) : [];
        if (smaller.length > 0) {
          split++;
          next.push(...smaller);
          return;
        }
        errors.push(`getRecordings ${prefix}: ${message}`);
        listingComplete = false;
      }
    });
    level = next;
  }
  if (unlisted > 0) {
    errors.push(`getRecordings: ${unlisted} slice(s) not listed for time`);
    listingComplete = false;
  }
  const now = deps.now();
  const plan = selectExpired(listed, params, now);
  deps.log(`retention: ${listed.length} recording(s) listed${split > 0 ? ` (${split} slice(s) split for size or time)` : ''}, ${plan.expired.length} older than ${params.days} days, ${plan.undated} without a usable end time or ID (kept)`);

  if (plan.held) {
    const oldest = plan.expired[0];
    const why = params.maxPerRun === 0
      ? 'bbb.recordingRetentionMaxPerRun is 0: the retention run only reports.'
      : `That is more than bbb.recordingRetentionMaxPerRun (${params.maxPerRun}), so none was deleted. Check the clock and bbb.recordingRetentionDays; when the number is right, raise bbb.recordingRetentionMaxPerRun above it and deploy.`;
    deps.log(`retention: held, ${plan.expired.length} due, maxPerRun ${params.maxPerRun}`);
    try {
      await deps.sns.send(new PublishCommand({
        TopicArn: env.TOPIC_ARN,
        Subject: `BigBlueButton ${env.STAGE}: ${plan.expired.length} recordings past retention, none deleted`.slice(0, 100),
        Message: [
          `${plan.expired.length} recording(s) of stage ${env.STAGE} ended more than ${params.days} days ago (the oldest on ${day(oldest.endTime!)}).`,
          why,
          'Nothing else was changed. The next run is tomorrow night.',
        ].join('\n'),
      }));
    } catch (e) {
      errors.push(`report: ${(e as Error).message}`);
    }
  }

  let deleted = 0;
  let gone = 0;
  let left = 0;
  const removed = new Set<string>();
  await pool(plan.toDelete, RETENTION_PARALLEL, async (r) => {
    if (remainingMs() < RETENTION_MARGIN_MS + FILES_RESERVE_MS) {
      left++;
      return;
    }
    try {
      const answer = await probe(deleteRecordingRequest(base, scaleliteSecret, r.id));
      if (answer.status !== 200) throw new Error(`HTTP ${answer.status}`);
      if (parseDeleted(answer.body) === 'gone') {
        gone++;
        removed.add(r.id);
        deps.log(`gone already ${r.id}`);
        return;
      }
      deleted++;
      removed.add(r.id);
      deps.log(`deleted ${r.id} (${r.state}, ended ${day(r.endTime!)}, ${Math.floor((now - r.endTime!) / DAY_MS)} days ago)`);
    } catch (e) {
      errors.push(`deleteRecordings ${r.id}: ${(e as Error).message}`);
      deps.log(`failed ${r.id}: ${(e as Error).message}`);
    }
  });
  if (left > 0) deps.log(`retention: stopped for time, ${left} due recording(s) left for the next run`);

  // The files on EFS of recordings Scalelite lists as deleted (its 1.8.7 removes only the published copy).
  const fileErrors: string[] = [];
  const files = { candidates: 0, confirmed: 0, removed: 0, left: 0 };
  const callFiles = async <T>(event: Record<string, unknown>): Promise<T | undefined> => {
    try {
      return await filesCall<T>(deps.lambda, env.FILES_FUNCTION, event);
    } catch (e) {
      fileErrors.push(`recording files ${String(event.mode)}: ${(e as Error).message}`);
      return undefined;
    }
  };
  const budget = (most: number) => Math.min(most, remainingMs() - RETENTION_MARGIN_MS);
  if (budget(FILES_LIST_BUDGET_MS) < FILES_MIN_MS) fileErrors.push('recording files: no time left for the files step');
  else {
    const list = await callFiles<ListAnswer>({ mode: 'list', budgetMs: budget(FILES_LIST_BUDGET_MS) });
    // Every unpublished recording older than a day has such a directory. Those this run listed as
    // published or unpublished and did not try to delete are alive; asking Scalelite about each would cost a probe
    // call per recording and night. Leaving one out only delays its removal, it never removes anything.
    const due = new Set(plan.toDelete.map((r) => r.id));
    const alive = new Set(listed.filter((r) => !due.has(r.id)).map((r) => r.id));
    const unknown = (list?.ids ?? []).filter((id) => !alive.has(id));
    const candidates = unknown.slice(0, FILES_MAX_PER_RUN);
    files.candidates = candidates.length;
    const confirmed = new Set<string>();
    let unchecked = 0;
    await pool(candidates, RETENTION_PARALLEL, async (id) => {
      if (remainingMs() < RETENTION_MARGIN_MS + FILES_MIN_MS) {
        unchecked++;
        return;
      }
      try {
        const answer = await probe(getDeletedRecordingRequest(base, scaleliteSecret, id));
        if (answer.status !== 200) throw new Error(`HTTP ${answer.status}`);
        if (confirmDeleted(parseRecordingList(answer.body), id, now)) confirmed.add(id);
      } catch (e) {
        fileErrors.push(`getRecordings deleted ${shortId(id)}: ${(e as Error).message}`);
      }
    });
    const ids = candidates.filter((id) => confirmed.has(id));
    files.confirmed = ids.length;
    files.left = ids.length;
    if (ids.length > 0 && params.maxPerRun > 0) {
      if (budget(FILES_DELETE_BUDGET_MS) < FILES_MIN_MS) fileErrors.push('recording files: no time left to remove');
      else {
        const done = await callFiles<DeleteAnswer>({ mode: 'delete', ids, budgetMs: budget(FILES_DELETE_BUDGET_MS) });
        if (done !== undefined) {
          files.removed = done.removed;
          files.left = ids.length - done.removed - done.gone;
          fileErrors.push(...done.errors.map((x) => `recording files ${x}`));
        }
      }
    }
    deps.log(`retention: recording files: ${list?.ids.length ?? 0} unchanged for a day on EFS, ${(list?.ids.length ?? 0) - unknown.length} still listed at Scalelite, ${files.candidates} checked${list?.more || unknown.length > candidates.length ? ' (more for the next run)' : ''}, ${files.confirmed} deleted at Scalelite, ${files.removed} removed, ${files.left} left${unchecked > 0 ? `, ${unchecked} not checked for time` : ''}${params.maxPerRun === 0 && files.confirmed > 0 ? ' (maxPerRun 0: only reported)' : ''}`);
  }
  errors.push(...fileErrors);

  // No RecordingsStored at all when a slice failed; a missing value is "unknown", a 0 is "nothing stored".
  const stored = recordingsStored(listed, removed, listingComplete);
  const metrics = {
    RecordingsExpired: plan.expired.length, RecordingsDeleted: deleted, RecordingFilesDeleted: files.removed, RecordingFilesLeft: files.left,
    RecordingFileErrors: fileErrors.length, RetentionErrors: errors.length, ...(stored === undefined ? {} : { RecordingsStored: stored }),
  };
  try {
    await deps.cloudwatch.send(new PutMetricDataCommand({
      Namespace: env.METRIC_NAMESPACE,
      MetricData: Object.entries(metrics).map(([MetricName, Value]) => ({ MetricName, Value, Unit: 'Count', Timestamp: new Date(now), Dimensions: [{ Name: 'Stage', Value: env.STAGE }] })),
    }));
  } catch (e) {
    errors.push(`metrics: ${(e as Error).message}`);
  }
  deps.log(`retention: ${deleted} deleted, ${gone} gone already, ${stored === undefined ? 'stored unknown (listing incomplete)' : `${stored} stored`}, ${errors.length} error(s)${plan.held ? ', held' : ''}`);
  if (errors.length > 0) throw new Error(`${errors.length} retention error(s): ${errors.slice(0, 5).join('; ')}`);
  return { listed: listed.length, expired: plan.expired.length, deleted, gone, held: plan.held, undated: plan.undated, left, stored, files };
}
