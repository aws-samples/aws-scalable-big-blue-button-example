import { PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { ListTasksCommand, RunTaskCommand } from '@aws-sdk/client-ecs';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { recordKey } from './bbb.ts';

/**
 * The recording hand-off off the hosts (recording.offHost, landing S1-06c), two functions of the automation zip:
 *
 * - `recordingHandoff`, outside the VPC (ECS, SQS and Lambda without NAT or interface endpoints), deployed twice
 *   (landing S1-06f): the hand-off function for the schedule and the task state changes, one run at a time, and the
 *   start function for the queue alone, so that a scan never takes the concurrency the queue's batches need:
 *   - {"source":"schedule"} every minute: asks `handoffFiles` for the recordings in ready/ (the slot hosts put them there,
 *     assets/bbb-host/recording-handoff.rb), sends one message per recording to the FIFO queue (group and deduplication
 *     by recording id and attempt), then has them moved to queued/. It writes StaleRecordings to CloudWatch: the
 *     recordings in queued/ older than QUEUED_WARN_AGE_MS, whose alarm mails before their raw copy goes.
 *   - a batch of the queue (event source mapping, one message): starts the worker task for the recording with
 *     ecs:RunTask, startedBy = recording id, unless ListTasks shows one running already. A failed start goes back to the
 *     queue (batchItemFailures); after MAX_RECEIVES the queue moves it to the dead-letter queue.
 *   - an ECS task state change of a stopped worker task (EventBridge rule): exit 0 is done; any other end sends the next
 *     attempt to the queue, and after MAX_ATTEMPTS the recording goes to the dead-letter queue, whose alarm mails the
 *     topic. queued/<id> stays until the worker wrote done/<id>, so a recording in the dead-letter queue can be started
 *     again by sending its message back (cdk/README.md, Operations).
 * - `handoffFiles`, inside the VPC with the access point /handoff mounted at HANDOFF_ROOT and nothing else (no AWS API,
 *   NFS only): {"mode":"list"} lists ready/, sweeps tmp/, done/, norecord/ and queued/ and counts the old entries of
 *   queued/, {"mode":"queue","ids":[...]} moves ready/<id>
 *   to queued/<id>, and {"mode":"handed","keys":[...]} (the scaler, landing S1-06d) answers which record keys are in
 *   ready/, queued/, done/ or norecord/.
 * Logs carry recording ids, counts and error codes, never a file's content.
 */

/** A BigBlueButton record id: SHA-1 of the meeting id, then the start time in milliseconds (recording-handoff.rb ID). */
export const RECORDING_ID = /^[0-9a-f]{40}-[0-9]{13}$/;
/** Worker tasks per recording; then the dead-letter queue. */
export const MAX_ATTEMPTS = 3;
/** Receives of one message before the queue moves it to the dead-letter queue (a start that keeps failing); at least 5,
 *  as Lambda advises for a queue it reads (landing S1-06f). */
export const MAX_RECEIVES = 5;
/** The worker's container in the task definition (cdk/lib/recording-worker.ts WORKER_CONTAINER). */
export const WORKER_CONTAINER = 'worker';
/** Recordings one scan sends; the rest wait a minute. */
export const MAX_PER_SCAN = 20;
/** A half copy in tmp/ older than this is removed (a host that went during its copy, recording-handoff.rb). */
export const TMP_MAX_AGE_MS = 2 * 24 * 3600_000;
/** A done/<id> or norecord/<id> marker older than this is removed: no message of it can come back after so long, and
 *  no scaler holds a host so long for it (recording.handoffHoldMin is 720 at most). */
export const DONE_MAX_AGE_MS = 30 * 24 * 3600_000;
/** A raw copy in queued/ older than this counts as stale (landing S1-06f): three attempts of at most 6 hours each and
 *  their starts end well before; its alarm (recording-queued-stale) mails the topic. */
export const QUEUED_WARN_AGE_MS = 2 * 24 * 3600_000;
/** A raw copy in queued/ older than this is removed (privacy and cost): the queues keep a message 14 days, so its
 *  message is gone too and nothing can start it again; the alarm has mailed for 12 days by then. The worker renews
 *  the age at each attempt (recording-worker.rb), so a recording sent back from the dead-letter queue gets the full time. */
export const QUEUED_MAX_AGE_MS = 14 * 24 * 3600_000;

export const RECORDING_HANDOFF_ENV = {
  CLUSTER_ARN: 'the ECS cluster the worker tasks run in',
  TASK_DEFINITION_ARN: 'the recording worker task definition (one revision)',
  SUBNETS: 'the public subnets of the worker tasks, comma-separated (no NAT gateway: a task gets a public IPv4)',
  SECURITY_GROUP: 'the worker tasks\' security group (HTTPS out for ECR and CloudWatch Logs, NFS to EFS, no ingress)',
  QUEUE_URL: 'the FIFO queue of recordings to process',
  DEAD_LETTER_URL: 'its FIFO dead-letter queue',
  FILES_FUNCTION: 'the handoffFiles function inside the VPC',
  STAGE: 'the stage (config file name): the Stage dimension of StaleRecordings',
  METRIC_NAMESPACE: 'the namespace of StaleRecordings (BBB/Cluster, as the scaler\'s)',
} as const;

export const HANDOFF_FILES_ENV = {
  HANDOFF_ROOT: 'where the access point /handoff is mounted (the function\'s file system local mount path, /mnt/...)',
} as const;

export interface HandoffSettings {
  readonly cluster: string;
  readonly taskDefinition: string;
  readonly subnets: readonly string[];
  readonly securityGroup: string;
  readonly queueUrl: string;
  readonly deadLetterUrl: string;
  readonly filesFunction: string;
  readonly stage: string;
  readonly namespace: string;
}

const missingKeys = (env: Readonly<Record<string, string | undefined>>, keys: readonly string[]) => keys.filter((k) => !env[k]);

export function handoffSettings(env: Readonly<Record<string, string | undefined>>): HandoffSettings {
  const missing = missingKeys(env, Object.keys(RECORDING_HANDOFF_ENV));
  if (missing.length > 0) throw new Error(`recording hand-off environment: ${missing.join(', ')} missing`);
  return {
    cluster: env.CLUSTER_ARN!,
    taskDefinition: env.TASK_DEFINITION_ARN!,
    subnets: env.SUBNETS!.split(','),
    securityGroup: env.SECURITY_GROUP!,
    queueUrl: env.QUEUE_URL!,
    deadLetterUrl: env.DEAD_LETTER_URL!,
    filesFunction: env.FILES_FUNCTION!,
    stage: env.STAGE!,
    namespace: env.METRIC_NAMESPACE!,
  };
}

export function handoffFilesSettings(env: Readonly<Record<string, string | undefined>>): { readonly root: string } {
  const missing = missingKeys(env, Object.keys(HANDOFF_FILES_ENV));
  if (missing.length > 0) throw new Error(`hand-off files environment: ${missing.join(', ')} missing`);
  if (!/^\/mnt\/[a-z][a-z0-9-]{0,62}$/.test(env.HANDOFF_ROOT!)) throw new Error('hand-off files environment: HANDOFF_ROOT must be /mnt/<name>');
  return { root: env.HANDOFF_ROOT! };
}

// ---- handoffFiles (inside the VPC)

/** What the function needs of node:fs/promises (tests pass the real module on a temporary directory). */
export interface HandoffFs {
  readdir(p: string): Promise<string[]>;
  lstat(p: string): Promise<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; mtimeMs: number }>;
  rename(from: string, to: string): Promise<void>;
  rm(p: string, options: { recursive: true; force: true }): Promise<void>;
  mkdir(p: string, options: { recursive: true }): Promise<unknown>;
}

export interface ListFilesAnswer { readonly ids: readonly string[]; readonly more: boolean; readonly skipped: number; readonly stale: number; readonly swept: { readonly tmp: number; readonly done: number; readonly norecord: number; readonly queued: number } }
export interface QueueFilesAnswer { readonly moved: number; readonly gone: number; readonly kept: number }
export interface HandedFilesAnswer { readonly handed: readonly string[] }
/** A record key (bbb.ts recordKey). */
export const RECORD_KEY = /^[0-9a-f]{8}$/;
/** Keys one 'handed' call takes: the 28 a recordings tag holds at most (scaler-types.ts TAG_VALUE_MAX) of every slot of a large stage. */
export const MAX_KEYS = 1000;

const code = (e: unknown) => (typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : 'error');

/** The names in dir, sorted; none when dir does not exist. dir itself must be a real directory: a link put in place of
 *  ready/, queued/, done/ or tmp/ is refused, never followed (landing S1-06f). */
async function entries(fs: HandoffFs, dir: string): Promise<string[]> {
  try {
    const s = await fs.lstat(dir);
    if (s.isSymbolicLink() || !s.isDirectory()) throw new Error(`${dir} is no directory`);
    return (await fs.readdir(dir)).sort();
  } catch (e) {
    if (code(e) === 'ENOENT') return [];
    throw e;
  }
}

/** Removes the entries of dir older than maxAgeMs (rm never follows a link); returns how many. */
async function sweep(fs: HandoffFs, dir: string, maxAgeMs: number, now: number): Promise<number> {
  let n = 0;
  for (const name of await entries(fs, dir)) {
    const s = await fs.lstat(`${dir}/${name}`);
    if (now - s.mtimeMs <= maxAgeMs) continue;
    await fs.rm(`${dir}/${name}`, { recursive: true, force: true });
    n++;
  }
  return n;
}

/** queued/ (landing S1-06f): removes the raw copies older than QUEUED_MAX_AGE_MS and counts the stale ones younger than
 *  that. Only a real directory named by a record id; any other name or a link stays for a person (rm never follows one). */
async function sweepQueued(fs: HandoffFs, dir: string, now: number): Promise<{ removed: number; stale: number }> {
  let removed = 0;
  let stale = 0;
  for (const name of await entries(fs, dir)) {
    if (!RECORDING_ID.test(name)) continue;
    const s = await fs.lstat(`${dir}/${name}`);
    if (s.isSymbolicLink() || !s.isDirectory()) continue;
    const age = now - s.mtimeMs;
    if (age > QUEUED_MAX_AGE_MS) {
      await fs.rm(`${dir}/${name}`, { recursive: true, force: true });
      removed++;
    } else if (age > QUEUED_WARN_AGE_MS) {
      stale++;
    }
  }
  return { removed, stale };
}

export async function runHandoffFiles(event: unknown, settings: { readonly root: string }, deps: { fs: HandoffFs; now: () => number; log: (line: string) => void }): Promise<ListFilesAnswer | QueueFilesAnswer | HandedFilesAnswer> {
  const e = event as { mode?: unknown; ids?: unknown; keys?: unknown } | null;
  const { fs, log } = deps;
  const { root } = settings;
  if (e?.mode === 'list') {
    const now = deps.now();
    const queued = await sweepQueued(fs, `${root}/queued`, now);
    const swept = {
      tmp: await sweep(fs, `${root}/tmp`, TMP_MAX_AGE_MS, now), done: await sweep(fs, `${root}/done`, DONE_MAX_AGE_MS, now),
      norecord: await sweep(fs, `${root}/norecord`, DONE_MAX_AGE_MS, now), queued: queued.removed,
    };
    const ids: string[] = [];
    let skipped = 0;
    let more = false;
    for (const name of await entries(fs, `${root}/ready`)) {
      const s = RECORDING_ID.test(name) ? await fs.lstat(`${root}/ready/${name}`) : undefined;
      // Only a real directory named by a record id; anything else stays for a person to look at.
      if (!s || s.isSymbolicLink() || !s.isDirectory()) {
        skipped++;
        continue;
      }
      if (ids.length === MAX_PER_SCAN) {
        more = true;
        break;
      }
      ids.push(name);
    }
    log(`hand-off files: ${ids.length} ready${more ? ' (more waiting)' : ''}, ${skipped} skipped, ${queued.stale} stale in queued/, swept ${swept.tmp} from tmp/, ${swept.done} from done/, ${swept.norecord} from norecord/ and ${swept.queued} from queued/`);
    return { ids, more, skipped, stale: queued.stale, swept };
  }
  if (e?.mode === 'queue') {
    if (!Array.isArray(e.ids) || e.ids.length > MAX_PER_SCAN || !e.ids.every((id) => typeof id === 'string' && RECORDING_ID.test(id))) {
      throw new Error(`hand-off files: ids must be at most ${MAX_PER_SCAN} record ids; nothing done`);
    }
    await fs.mkdir(`${root}/queued`, { recursive: true });
    let moved = 0;
    let gone = 0;
    let kept = 0;
    for (const id of e.ids as string[]) {
      try {
        // A recording queued already (a hand-off repeated after its first copy) keeps the queued copy.
        await fs.lstat(`${root}/queued/${id}`);
        kept++;
        continue;
      } catch (err) {
        if (code(err) !== 'ENOENT') throw err;
      }
      try {
        await fs.rename(`${root}/ready/${id}`, `${root}/queued/${id}`);
        moved++;
      } catch (err) {
        if (code(err) !== 'ENOENT') throw err;
        gone++;
      }
    }
    log(`hand-off files: ${moved} moved to queued/, ${gone} gone, ${kept} queued already`);
    return { moved, gone, kept };
  }
  if (e?.mode === 'handed') {
    // The scaler's question (landing S1-06d): which of these record keys are in the hand-off? A recording counts from the
    // host's rename to ready/<id> on, then in queued/ and in done/ (kept DONE_MAX_AGE_MS). A meeting the host archived
    // without recording marks counts from its marker norecord/<id> on (landing S1-06e, recording-handoff.rb --norecord):
    // nothing of it is processed, so nothing holds its host. Names only: nothing is read.
    if (!Array.isArray(e.keys) || e.keys.length > MAX_KEYS || !e.keys.every((k) => typeof k === 'string' && RECORD_KEY.test(k))) {
      throw new Error(`hand-off files: keys must be at most ${MAX_KEYS} record keys; nothing done`);
    }
    const wanted = new Set(e.keys as string[]);
    const found = new Set<string>();
    for (const dir of ['ready', 'queued', 'done', 'norecord']) {
      for (const name of await entries(fs, `${root}/${dir}`)) {
        if (!RECORDING_ID.test(name) || !wanted.has(recordKey(name))) continue;
        // ready/ as list mode reads it: only a real directory is a recording the host handed off; a marker in
        // norecord/ only as a regular file.
        if (dir === 'ready' || dir === 'norecord') {
          const s = await fs.lstat(`${root}/${dir}/${name}`);
          if (s.isSymbolicLink() || (dir === 'ready' ? !s.isDirectory() : !s.isFile())) continue;
        }
        found.add(recordKey(name));
      }
    }
    log(`hand-off files: ${found.size} of ${wanted.size} record keys handed off`);
    return { handed: [...found].sort() };
  }
  throw new Error('hand-off files: mode must be list, queue or handed; nothing done');
}

// ---- recordingHandoff (outside the VPC)

export interface HandoffDeps {
  readonly ecs: { send(command: ListTasksCommand | RunTaskCommand): Promise<{ taskArns?: string[]; tasks?: unknown[]; failures?: { reason?: string }[] }> };
  readonly sqs: { send(command: SendMessageCommand): Promise<unknown> };
  readonly lambda: { send(command: InvokeCommand): Promise<{ Payload?: Uint8Array; FunctionError?: string }> };
  readonly cloudwatch: { send(command: PutMetricDataCommand): Promise<unknown> };
  readonly log: (line: string) => void;
}

interface Job { readonly id: string; readonly attempt: number }

/** A message body of the queue: {"id":<record id>,"attempt":1..MAX_ATTEMPTS}; undefined for anything else. */
export function parseJob(body: unknown): Job | undefined {
  let j: { id?: unknown; attempt?: unknown };
  try {
    j = typeof body === 'string' ? JSON.parse(body) : (body as typeof j);
  } catch {
    return undefined;
  }
  if (typeof j?.id !== 'string' || !RECORDING_ID.test(j.id) || !Number.isInteger(j.attempt) || (j.attempt as number) < 1 || (j.attempt as number) > MAX_ATTEMPTS) return undefined;
  return { id: j.id, attempt: j.attempt as number };
}

async function files(s: HandoffSettings, deps: HandoffDeps, event: object): Promise<unknown> {
  const answer = await deps.lambda.send(new InvokeCommand({ FunctionName: s.filesFunction, InvocationType: 'RequestResponse', Payload: new TextEncoder().encode(JSON.stringify(event)) }));
  const payload = answer.Payload ? new TextDecoder().decode(answer.Payload) : '';
  if (answer.FunctionError) throw new Error(`hand-off files: ${answer.FunctionError}`);
  return JSON.parse(payload);
}

/** One message: group and deduplication id by recording and attempt, so that a repeated send within 5 minutes is one. */
const send = (deps: HandoffDeps, queueUrl: string, job: Job, extra: Record<string, unknown> = {}) => deps.sqs.send(new SendMessageCommand({
  QueueUrl: queueUrl,
  MessageBody: JSON.stringify({ ...job, ...extra }),
  MessageGroupId: job.id,
  MessageDeduplicationId: `${job.id}-${job.attempt}`,
}));

async function scan(s: HandoffSettings, deps: HandoffDeps) {
  const listed = await files(s, deps, { mode: 'list' }) as ListFilesAnswer;
  const sent: string[] = [];
  for (const id of listed.ids) {
    await send(deps, s.queueUrl, { id, attempt: 1 });
    sent.push(id);
  }
  // Moved only after the send: a run that stops between the two sends them again next minute, and the queue's
  // deduplication or ListTasks catches the repeat.
  const queued = sent.length ? await files(s, deps, { mode: 'queue', ids: sent }) as QueueFilesAnswer : { moved: 0, gone: 0, kept: 0 };
  // Every minute, also 0: the alarm recording-queued-stale mails while a raw copy waits to be removed (landing S1-06f).
  await deps.cloudwatch.send(new PutMetricDataCommand({
    Namespace: s.namespace,
    MetricData: [{ MetricName: 'StaleRecordings', Value: listed.stale, Unit: 'Count', Dimensions: [{ Name: 'Stage', Value: s.stage }] }],
  }));
  deps.log(`recording hand-off: ${sent.length} sent to the queue${listed.more ? ', more waiting' : ''}, ${queued.moved} moved to queued/, ${listed.stale} stale, ${listed.swept.queued} removed from queued/`);
  return { sent: sent.length, ...queued };
}

async function start(s: HandoffSettings, deps: HandoffDeps, job: Job): Promise<'started' | 'running'> {
  // A task of this recording that runs (or starts) already: this message is a repeat, and the task's end decides.
  const running = await deps.ecs.send(new ListTasksCommand({ cluster: s.cluster, startedBy: job.id, desiredStatus: 'RUNNING' }));
  if ((running.taskArns ?? []).length > 0) return 'running';
  const out = await deps.ecs.send(new RunTaskCommand({
    cluster: s.cluster,
    taskDefinition: s.taskDefinition,
    launchType: 'FARGATE',
    count: 1,
    startedBy: job.id,
    propagateTags: 'TASK_DEFINITION',
    enableECSManagedTags: true,
    networkConfiguration: { awsvpcConfiguration: { subnets: [...s.subnets], securityGroups: [s.securityGroup], assignPublicIp: 'ENABLED' } },
    overrides: { containerOverrides: [{ name: WORKER_CONTAINER, environment: [{ name: 'RECORDING_ID', value: job.id }, { name: 'ATTEMPT', value: String(job.attempt) }] }] },
  }));
  if ((out.tasks ?? []).length !== 1 || (out.failures ?? []).length > 0) {
    throw new Error(`RunTask started no task: ${(out.failures ?? []).map((f) => f.reason ?? 'unknown').join(', ') || 'no failure named'}`);
  }
  return 'started';
}

interface TaskEvent {
  detail?: {
    clusterArn?: string;
    startedBy?: string;
    lastStatus?: string;
    stoppedReason?: string;
    containers?: { name?: string; exitCode?: number }[];
    overrides?: { containerOverrides?: { name?: string; environment?: { name?: string; value?: string }[] }[] };
  };
}

async function stopped(s: HandoffSettings, deps: HandoffDeps, event: TaskEvent) {
  const d = event.detail ?? {};
  if (d.clusterArn !== s.cluster || d.lastStatus !== 'STOPPED' || typeof d.startedBy !== 'string' || !RECORDING_ID.test(d.startedBy)) {
    deps.log('recording hand-off: a task state change that is no stopped worker task of this stage, ignored');
    return { result: 'ignored' };
  }
  const id = d.startedBy;
  const env = d.overrides?.containerOverrides?.find((c) => c.name === WORKER_CONTAINER)?.environment ?? [];
  const attempt = Number(env.find((v) => v.name === 'ATTEMPT')?.value);
  const exit = d.containers?.find((c) => c.name === WORKER_CONTAINER)?.exitCode;
  if (exit === 0) {
    deps.log(`recording hand-off: ${id} published (worker exit 0)`);
    return { result: 'done' };
  }
  // No exit code: the task never ran its worker (image pull, capacity); its stoppedReason says why.
  const why = exit === undefined ? `no exit code (${d.stoppedReason ?? 'no reason'})` : `exit ${exit}`;
  const n = Number.isInteger(attempt) && attempt >= 1 && attempt <= MAX_ATTEMPTS ? attempt : MAX_ATTEMPTS;
  if (n < MAX_ATTEMPTS) {
    await send(deps, s.queueUrl, { id, attempt: n + 1 });
    deps.log(`recording hand-off: ${id} attempt ${n} ended with ${why}, attempt ${n + 1} queued`);
    return { result: 'retry' };
  }
  await send(deps, s.deadLetterUrl, { id, attempt: n }, { reason: why });
  deps.log(`recording hand-off: ${id} attempt ${n} ended with ${why}, sent to the dead-letter queue; queued/${id} stays`);
  return { result: 'dead-letter' };
}

export async function runHandoff(event: unknown, settings: HandoffSettings, deps: HandoffDeps): Promise<unknown> {
  const e = event as { source?: unknown; 'detail-type'?: unknown; Records?: { messageId?: string; body?: string; eventSource?: string }[] } | null;
  if (e?.source === 'schedule') return scan(settings, deps);
  if (Array.isArray(e?.Records) && e.Records.every((r) => r.eventSource === 'aws:sqs')) {
    const batchItemFailures: { itemIdentifier: string }[] = [];
    for (const r of e.Records) {
      const job = parseJob(r.body);
      try {
        if (!job) throw new Error('the message is no recording job');
        deps.log(`recording hand-off: ${job.id} attempt ${job.attempt}: ${await start(settings, deps, job)}`);
      } catch (err) {
        // Back to the queue; after MAX_RECEIVES the queue moves it to the dead-letter queue.
        deps.log(`recording hand-off: message ${r.messageId}${job ? ` (${job.id})` : ''} not started: ${err instanceof Error ? err.message : 'error'}`);
        batchItemFailures.push({ itemIdentifier: r.messageId ?? '' });
      }
    }
    return { batchItemFailures };
  }
  if (e?.source === 'aws.ecs' && e['detail-type'] === 'ECS Task State Change') return stopped(settings, deps, e as TaskEvent);
  throw new Error('recording hand-off: an event that is no schedule, queue batch or ECS task state change; nothing done');
}
