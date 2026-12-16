// An in-memory world for the scaler's tests: fake Auto Scaling, ELB, EC2, CloudWatch, SNS, Secrets Manager
// and Lambda clients (the probe), and behind the probe a fake Scalelite and fake BigBlueButton hosts with their
// semantics: a cordoned server takes no new meeting, the poller disables an empty cordoned server and marks an
// unreachable one offline, meetings end by themselves, a recording is processed on its host after the meeting.
// A slot may have a warm pool (pool size 1 - desired, state Stopped, no reuse on scale-in) and then a
// warm-up launch hook (default CONTINUE after 1 minute); a host started from the pool is ready sooner. CloudWatch
// answers GetMetricData with each instance's CPU (cpuOf), one minute late, as detailed monitoring does.
// Scalelite also keeps the imported recordings (`archive`) with the semantics of its BigBlueButton API
// v1.8.7: getRecordings by ID prefix and state, deleteRecordings marks a row deleted and removes the files of a
// published recording only (an unpublished one keeps its files, as upstream's TODO says), notFound when no row matches.
// A second probe function, the retention probe, runs the real allowlist with PROBE_CALLS=retention.
// An unpublished recording's files are a real directory <root>/presentation/<id> in a temporary directory
// (its time: the end plus ten minutes of processing), and the recording files function is the real handler on it.
// Its ctime is the import, five minutes later, on the world's clock (a real ctime would be the test run's
// wall clock); deleteUser() deletes a recording as Greenlight does, and `removals` records each removal of files.
// The hosts a generation in `failing` launches never answer (a release that does not start).
// addArchived() takes the import time, for a recording imported long after its directory's mtime.
// The fake checks every checksum and lets the real probe allowlist (src/probe.ts allow) judge every URL.
// EC2 also keeps the prefix list bbb-test-own-hosts (`ownHosts`: version, state, MaxEntries, entries) with the
// semantics of ModifyManagedPrefixList: CurrentVersion must be the list's version, the result must fit MaxEntries, an
// added CIDR must be new and a removed one present; each change is a new version. Each slot instance gets a new
// public IPv4 at every start (also out of the warm pool), none while stopped; `turn` holds the TURN hosts.
// No AWS client, no network: each client is an object with send(command), dispatched on the command's class name.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runRecordingFiles } from '../../src/handlers/recording-files.ts';
import { handoffFilesFunction } from '../../src/handlers/scaler.ts';
import { runHandoffFiles } from '../../src/recording-handoff.ts';
import type { FilesFs } from '../../src/handlers/recording-files.ts';
import { allow, MAX_BYTES, withoutSecrets } from '../../src/probe.ts';
import type { ProbeCalls } from '../../src/probe.ts';
import type { RetentionDeps, RetentionEnv } from '../../src/handlers/retention.ts';
import type { ScalerDeps, ScalerEnv } from '../../src/handlers/scaler.ts';
import { T0 } from '../scaler-world.ts';

export const MIN = 60_000;
export const DOMAIN = 'conference.example.com';
export const VPC_CIDR = '10.20.0.0/16';
const SCALELITE_SECRET = 'scalelite-test-secret';
const BBB_SECRET = 'bbb-test-secret';
const ACCOUNT = '123456789012';

export const ENV: ScalerEnv = {
  STAGE: 'test', PROJECT: 'scalable-bigbluebutton', DOMAIN, PROBE_FUNCTION: 'bbb-test-probe',
  SCALELITE_SECRET_ARN: `arn:aws:secretsmanager:eu-central-1:${ACCOUNT}:secret:scalelite-AbCdEf`,
  BBB_SECRET_ARN: `arn:aws:secretsmanager:eu-central-1:${ACCOUNT}:secret:bbb-AbCdEf`,
  TOPIC_ARN: `arn:aws:sns:eu-central-1:${ACCOUNT}:bbb-test-scaler`, HOOK_NAME: 'bbb-drain', LAUNCH_HOOK_NAME: 'bbb-warm-up', METRIC_NAMESPACE: 'BBB/Cluster',
  OWN_HOSTS_LIST_ID: 'pl-0123456789abcdef0', SCALER_PARAMS: '{}',
};
export const RETENTION_ENV_TEST: RetentionEnv = {
  STAGE: ENV.STAGE, DOMAIN, PROBE_FUNCTION: 'bbb-test-retention-probe', FILES_FUNCTION: 'bbb-test-recording-files', SCALELITE_SECRET_ARN: ENV.SCALELITE_SECRET_ARN, TOPIC_ARN: ENV.TOPIC_ARN,
  METRIC_NAMESPACE: ENV.METRIC_NAMESPACE, RETENTION_PARAMS: '{"days":30,"maxPerRun":100}',
};
const PROBES: Record<string, ProbeCalls> = { [ENV.PROBE_FUNCTION]: 'scaler', [RETENTION_ENV_TEST.PROBE_FUNCTION]: 'retention' };

export type InstanceState = 'Pending' | 'Pending:Wait' | 'InService' | 'Terminating:Wait' | 'Terminated'
  | 'Warmed:Pending:Wait' | 'Warmed:Stopped' | 'Warmed:Terminating:Wait';
export interface FakeInstance {
  id: string; group: string; ip: string; state: InstanceState; launchedAt: number; readyAt: number; hookDeadline: number;
  /** When EC2 first started it: the attach time of its root volume, which stays when a warm-pool instance starts again. */
  createdAt: number;
  /** The BigBlueButton services of a crashed host do not answer. */
  crashed: boolean;
  /** Booted once into the warm pool: after a start it is in service and answers sooner (no system boot). */
  warmed: boolean;
  /** When it went InService: CloudWatch has its CPU one minute later. */
  inServiceAt?: number;
  /** What EC2 reports besides running, e.g. a stopped instance still waiting in its hook. */
  ec2State?: 'stopped' | 'stopping' | 'shutting-down';
  /** Its public IPv4 while EC2 runs it; a new one at each start. */
  publicIp?: string;
}
/** A TURN host of the stage (tag bbb:role turn), outside the slot groups. */
export interface FakeTurnHost { id: string; publicIp?: string; state: 'running' | 'stopping' | 'terminated' }
/** The prefix list bbb-<stage>-own-hosts. */
/** `pageSize`: GetManagedPrefixListEntries returns that many entries per page with a NextToken; absent: one page. */
export interface FakePrefixList { id: string; version: number; state: string; maxEntries: number; entries: Map<string, string>; pageSize?: number }
export interface FakeGroup { name: string; slot: string; az: string; desired: number; tags: Map<string, string>; targetGroups: string[]; warmPool: boolean; poolDeleting?: boolean }
/** WARM_UP_HOOK.heartbeatSeconds of cdk/lib/bbb-slot-generation.ts (60 s). */
const WARM_UP_MS = 1 * MIN;
/** The meetingID a meeting was created with (Greenlight's room through Scalelite), one per meeting. */
export const roomOf = (m: { id: string }) => `room-${m.id.slice(0, 12)}`;
/** `marks` false: created recordable, but nobody started the recording (archive finds no marks and hands nothing off). */
export interface FakeMeeting { id: string; instance: string; participants: number; videos: number; startedAt: number; endsAt: number; recorded: boolean; marks?: false }
/** `archiving` (recording.offHost only): archive, sanity and the copy to ready/ still run on the host, which the host's
 *  API does not show; `marks` false: archive ends with nothing to hand off. */
export interface FakeRecording { instance: string; meeting: string; readyAt: number; startedAt?: number; endedAt?: number; archiving?: true; marks?: false }
/** A recording Scalelite imported: `files` where its files are on the shared file system ('none': removed). */
export interface FakeArchived { id: string; state: 'processing' | 'processed' | 'published' | 'unpublished' | 'deleted'; published: boolean; endTime: number; files: 'published' | 'unpublished' | 'none'; deletedAt?: number; importedAt?: number }
export interface FakeServer { id: string; url: string; secret: string; state: 'enabled' | 'cordoned' | 'disabled'; online: boolean; load?: number; fails: number }

/** Random failures, each a probability per call; `lostAnswer`: a Scalelite POST takes effect but its answer is lost. */
export interface Faults { probeTimeout: number; scalelite5xx: number; throttle: number; lostAnswer: number }
export const NO_FAULTS: Faults = { probeTimeout: 0, scalelite5xx: 0, throttle: 0, lostAnswer: 0 };

/** The temporary directories of all fake clouds of a test file, removed when the process ends. */
const FILES_ROOTS: string[] = [];
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const throttled = () => Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export class FakeCloud {
  now = T0;
  readonly groups = new Map<string, FakeGroup>();
  readonly instances: FakeInstance[] = [];
  readonly servers: FakeServer[] = [];
  meetings: FakeMeeting[] = [];
  /** The scaler probe's chat text (PROBE_CHAT_MESSAGE); absent: sendChatMessage is refused. */
  chatMessage?: string;
  /** Every sendChatMessage that reached a running meeting. */
  chats: { meeting: string; instance: string; message: string; at: number }[] = [];
  recordings: FakeRecording[] = [];
  /** Scalelite's recordings. */
  readonly archive: FakeArchived[] = [];
  /** Every deleteRecordings that reached Scalelite: the recording, its age in ms at that time, and the probe function. */
  readonly deletions: { id: string; ageMs: number }[] = [];
  /** deleteRecordings of these IDs answers 500; of `vanished` ones notFound (deleted by someone else after the list). */
  readonly failDelete = new Set<string>();
  readonly vanished = new Set<string>();
  /** Every Scalelite call by the probe function that made it (scaler or retention). */
  readonly scaleliteCalls: { calls: ProbeCalls; call: string }[] = [];
  /** Broken promises: a host left with people or recordings on it, a step repeated on a state it had already made. */
  readonly violations: string[] = [];
  readonly repeated: string[] = [];
  readonly published: { Subject?: string; Message?: string }[] = [];
  readonly metrics: { MetricName?: string; Value?: number; Unit?: string }[][] = [];
  readonly calls: string[] = [];
  readonly hookEvents: string[] = [];
  /** Every GetMetricData query the scaler sent. */
  readonly cpuQueries: any[] = [];
  /** The CPU CloudWatch reports for an instance in service; undefined: no data point. */
  cpuOf: (i: FakeInstance) => number | undefined = (i) => 5 + 0.5 * this.meetings.filter((m) => m.instance === i.id).reduce((n, m) => n + m.participants, 0);
  /** Recordings that finished processing on their host (and reached the spool). */
  published_recordings = 0;
  /**
   * recording.offHost (landing S1-06d): a recorded meeting's end starts archive, sanity and the copy on its host (2 to
   * 40 minutes, invisible to getRecordings); then the recording is a real directory ready/<id> of handoffRoot, which the
   * hand-off scan moves on to queued/ and the worker to done/ (both a random draw per minute). The hand-off files
   * function is the real handler on that directory. A meeting without recording marks ends its archive with the host's
   * marker norecord/<id> (landing S1-06e, recording-handoff.rb --norecord), unless `norecordMarkers` is false.
   */
  offHost = false;
  /** Recordings that reached ready/ (off the host). */
  handedOff = 0;
  /** Meetings without a recording whose host wrote norecord/<id>. */
  norecordMarked = 0;
  norecordMarkers = true;
  /** Every 'handed' question of the scaler to the hand-off files function; `handoffDown` answers each with an error,
   *  `handoffHang` never answers (an NFS mount that hangs) and ignores the caller's abort signal. */
  readonly handedQuestions: string[][] = [];
  handoffDown = false;
  handoffHang = false;
  private handoff?: string;
  get handoffRoot(): string {
    if (this.handoff === undefined) {
      this.handoff = fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-handoff-'));
      for (const d of ['ready', 'queued', 'done', 'tmp']) fs.mkdirSync(path.join(this.handoff, d));
      if (FILES_ROOTS.push(this.handoff) === 1) process.once('exit', () => { for (const r of FILES_ROOTS) fs.rmSync(r, { recursive: true, force: true }); });
    }
    return this.handoff;
  }
  lostRecordings = 0;
  faults: Faults = NO_FAULTS;
  /** Generations (like g2) whose newly launched hosts never answer: their starts time out. */
  readonly failing = new Set<string>();
  /** The file system the recording files function sees (a test may wrap it to inject failures). */
  filesFs: FilesFs = {
    ...fsp,
    // A recording directory's ctime is its import on the world's clock; every other entry has none (0).
    lstat: async (p: string) => {
      const s = await fsp.lstat(p);
      return { isDirectory: () => s.isDirectory(), isSymbolicLink: () => s.isSymbolicLink(), mtimeMs: s.mtimeMs, ctimeMs: this.imports.get(p) ?? 0 };
    },
  };
  private readonly imports = new Map<string, number>();
  /** Every event the recording files function got. */
  readonly filesEvents: any[] = [];
  /** Every removal of a recording's files: its state then, and how long its directory had not changed. */
  readonly removals: { id: string; state: FakeArchived['state']; unchangedMs: number }[] = [];
  private root?: string;
  /** The access point's directory (/recordings/unpublished), a temporary directory made on first use. */
  get filesRoot(): string {
    if (this.root === undefined) {
      this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-unpublished-'));
      if (FILES_ROOTS.push(this.root) === 1) process.once('exit', () => { for (const r of FILES_ROOTS) fs.rmSync(r, { recursive: true, force: true }); });
    }
    return this.root;
  }
  readonly turn: FakeTurnHost[] = [];
  readonly ownHosts: FakePrefixList = { id: ENV.OWN_HOSTS_LIST_ID, version: 1, state: 'create-complete', maxEntries: 32, entries: new Map() };
  /** Every ModifyManagedPrefixList that EC2 took. */
  readonly listChanges: { version: number; add: string[]; remove: string[]; at: number }[] = [];
  /** Called before each ModifyManagedPrefixList is judged (a test may change the list there, as someone else would). */
  onModify: () => void = () => {};
  private ipSeq = 0;
  /** A fresh public IPv4 from 198.51.100.0/24 and 203.0.113.0/24 (documentation ranges). */
  nextPublicIp() {
    const n = ++this.ipSeq;
    return `${n % 2 === 0 ? '198.51.100' : '203.0.113'}.${(n % 250) + 1}`;
  }
  /** The public IPv4 of the instances EC2 reports pending or running, as the scaler should list them. */
  runningPublicIps() {
    return [...this.instances.filter((i) => this.ec2StateOf(i) === 'running' && i.publicIp).map((i) => i.publicIp!), ...this.turn.filter((t) => t.state === 'running' && t.publicIp).map((t) => t.publicIp!)].sort();
  }
  /** EC2's state of a slot instance: a warm-pool instance is stopped once warmed, every other one runs until it terminates. */
  ec2StateOf(i: FakeInstance) {
    return i.state === 'Terminated' ? 'terminated' : i.ec2State ?? (i.state === 'Warmed:Stopped' ? 'stopped' : 'running');
  }
  /** Called after each successful updateServer, with the new state (the kill test ends the run's time there). */
  onUpdate: (state: string) => void = () => {};
  private seq = 0;

  readonly random: () => number;
  readonly bootMin: { inService: number; ready: number; warmInService: number; warmReady: number };

  constructor(slots: readonly { slot: string; az: string; warm?: boolean }[], random: () => number = Math.random, bootMin = { inService: 2, ready: 6, warmInService: 1, warmReady: 4 }) {
    this.random = random;
    this.bootMin = bootMin;
    for (const { slot, az, warm } of slots) {
      const name = `Bbb-test-Media-${slot}-AutoScalingGroup-${slot.toUpperCase()}`;
      this.groups.set(name, {
        name, slot, az, desired: 0, warmPool: warm === true, targetGroups: [`arn:aws:elasticloadbalancing:eu-central-1:${ACCOUNT}:targetgroup/${slot}/0`, `arn:aws:elasticloadbalancing:eu-central-1:${ACCOUNT}:targetgroup/${slot}-int/1`],
        tags: new Map([['project', ENV.PROJECT], ['stage', ENV.STAGE], ['bbb:slot', slot], ['bbb:generation', slot.split('-')[0]]]),
      });
    }
  }

  private chance(p: number) { return p > 0 && this.random() < p; }
  live(group: string) { return this.instances.filter((i) => i.group === group && (i.state === 'Pending' || i.state === 'Pending:Wait' || i.state === 'InService')); }
  waiting(group: string) { return this.instances.filter((i) => i.group === group && i.state === 'Terminating:Wait'); }
  pool(group: string) { return this.instances.filter((i) => i.group === group && i.state.startsWith('Warmed:')); }
  protected answering(i: FakeInstance) { return !i.crashed && (i.state === 'InService' || i.state === 'Terminating:Wait') && this.now >= i.readyAt; }
  /** Through the ALB: only a registered (InService), healthy host. */
  protected viaAlb(i: FakeInstance | undefined) { return i !== undefined && i.state === 'InService' && this.answering(i); }
  busy(instance: string) {
    return { meetings: this.meetings.filter((m) => m.instance === instance).length, recordings: this.recordings.filter((r) => r.instance === instance).length };
  }

  protected terminate(i: FakeInstance, why: string) {
    const { meetings, recordings } = this.busy(i.id);
    if (meetings > 0) this.violations.push(`${this.time()} ${i.id} terminated (${why}) with ${meetings} meeting(s)`);
    if (recordings > 0) {
      this.violations.push(`${this.time()} ${i.id} terminated (${why}) with ${recordings} recording(s) in processing`);
      this.lostRecordings += recordings;
    }
    this.meetings = this.meetings.filter((m) => m.instance !== i.id);
    this.recordings = this.recordings.filter((r) => r.instance !== i.id);
    i.state = 'Terminated';
    delete i.publicIp;
  }
  time() { return `t+${Math.round((this.now - T0) / MIN)}min`; }

  protected launch(g: FakeGroup, state: InstanceState): FakeInstance {
    const n = ++this.seq;
    const i: FakeInstance = { id: `i-${String(n).padStart(17, '0')}`, group: g.name, ip: `10.20.${n % 250}.${(n * 7) % 250 + 4}`, state, launchedAt: this.now, createdAt: this.now, readyAt: this.now + this.bootMin.ready * MIN, hookDeadline: this.now + WARM_UP_MS, crashed: this.failing.has(g.slot.split('-')[0]), warmed: false, publicIp: this.nextPublicIp() };
    this.instances.push(i);
    if (state.endsWith(':Wait')) this.hookEvents.push(g.name);
    return i;
  }
  /** Out of the launch hook (completed or timed out with CONTINUE): boot and readiness count from here. */
  private proceed(i: FakeInstance) {
    i.state = 'Pending';
    i.launchedAt = this.now;
    i.readyAt = this.now + (i.warmed ? this.bootMin.warmReady : this.bootMin.ready) * MIN;
  }
  /**
   * Auto Scaling's own reconciliation of one group: launch to desired (from the warm pool first), or take an instance
   * into its termination hook; then the warm pool to its size, 1 - desired: launch into it, or take the extra one into
   * the termination hook (Warmed:Terminating:Wait). A group with a warm pool has the warm-up launch hook.
   */
  protected reconcile(g: FakeGroup) {
    const live = this.live(g.name);
    if (live.length < g.desired) {
      const warm = this.pool(g.name).find((i) => i.state === 'Warmed:Stopped');
      if (warm) {
        warm.state = 'Pending:Wait';
        // EC2 starts the stopped instance: a new public IPv4.
        warm.publicIp = this.nextPublicIp();
        warm.hookDeadline = this.now + WARM_UP_MS;
        this.hookEvents.push(g.name);
      } else this.launch(g, g.warmPool ? 'Pending:Wait' : 'Pending');
    } else if (live.length > g.desired) {
      const i = live.sort((a, b) => a.launchedAt - b.launchedAt)[0];
      this.enterHook(i);
    }
    if (!g.warmPool) return;
    if (g.poolDeleting) {
      if (this.pool(g.name).length === 0) g.warmPool = g.poolDeleting = false;
      return;
    }
    const pooled = this.pool(g.name).filter((i) => i.state !== 'Warmed:Terminating:Wait');
    const size = Math.max(0, 1 - g.desired);
    if (pooled.length < size) this.launch(g, 'Warmed:Pending:Wait');
    for (const extra of pooled.slice(size)) {
      extra.state = 'Warmed:Terminating:Wait';
      extra.hookDeadline = this.now + 60 * MIN;
      this.hookEvents.push(g.name);
    }
  }
  /** Deletes the warm pool (as when bbb.warmPool shrinks): PendingDelete until its instances, in the termination hook, are gone. */
  removeWarmPool(group: string) {
    const g = this.group(group);
    g.poolDeleting = true;
    for (const i of this.pool(group)) {
      i.state = 'Warmed:Terminating:Wait';
      i.hookDeadline = this.now + 60 * MIN;
      this.hookEvents.push(group);
    }
  }
  enterHook(i: FakeInstance) {
    i.state = 'Terminating:Wait';
    i.hookDeadline = this.now + 60 * MIN;
    this.hookEvents.push(i.group);
  }
  /** Terminates by hand (like TerminateInstanceInAutoScalingGroup without decrement): the hook holds it, a new one starts. */
  terminateByHand(group: string) {
    const i = this.live(group).find((x) => x.state === 'InService');
    if (i) this.enterHook(i);
  }

  /** One minute of the world: boots, hooks, meetings, recordings and Scalelite's poller. */
  advance(createMeetings: (cloud: FakeCloud) => void = () => {}) {
    this.now += MIN;
    for (const i of this.instances) {
      // Default results: the warm-up hook CONTINUEs after 1 minute, the termination hook ABANDONs (terminates) after its heartbeat.
      if (i.state === 'Pending:Wait' && this.now >= i.hookDeadline) this.proceed(i);
      if (i.state === 'Warmed:Pending:Wait' && this.now >= i.hookDeadline) { i.state = 'Warmed:Stopped'; i.warmed = true; delete i.publicIp; }
      if (i.state === 'Warmed:Terminating:Wait' && this.now >= i.hookDeadline) { i.state = 'Terminated'; delete i.publicIp; }
      if (i.state === 'Pending' && this.now - i.launchedAt >= (i.warmed ? this.bootMin.warmInService : this.bootMin.inService) * MIN) { i.state = 'InService'; i.inServiceAt = this.now; }
      if (i.state === 'Terminating:Wait' && this.now >= i.hookDeadline) this.terminate(i, 'hook heartbeat timeout, ABANDON');
    }
    for (const g of this.groups.values()) this.reconcile(g);
    if (this.offHost) this.moveHandoff();
    for (const m of this.meetings.filter((x) => x.endsAt <= this.now)) {
      if (m.recorded && this.offHost) this.recordings.push({ instance: m.instance, meeting: m.id, readyAt: this.now + (2 + Math.floor(this.random() * 39)) * MIN, archiving: true, ...(m.marks === false ? { marks: false as const } : {}) });
      else if (m.recorded) this.recordings.push({ instance: m.instance, meeting: m.id, readyAt: this.now + (5 + Math.floor(this.random() * 25)) * MIN, startedAt: m.startedAt, endedAt: this.now });
    }
    this.meetings = this.meetings.filter((m) => m.endsAt > this.now);
    for (const r of this.recordings.filter((x) => x.archiving && x.readyAt <= this.now)) {
      // The host's rename of tmp/<id> to ready/<id>: from here on the recording is off the host.
      if (r.marks !== false) {
        fs.mkdirSync(path.join(this.handoffRoot, 'ready', r.meeting));
        this.handedOff++;
      } else if (this.norecordMarkers) {
        fs.mkdirSync(path.join(this.handoffRoot, 'norecord'), { recursive: true });
        fs.writeFileSync(path.join(this.handoffRoot, 'norecord', r.meeting), '');
        this.norecordMarked++;
      }
    }
    this.recordings = this.recordings.filter((x) => !(x.archiving && x.readyAt <= this.now));
    const done = this.recordings.filter((r) => r.readyAt <= this.now);
    this.published_recordings += done.length;
    // Imported by Scalelite; published or not by a hash of the meeting (no draw from the random stream).
    for (const r of done) this.addArchived(r.endedAt ?? this.now, sha256(r.meeting).charCodeAt(0) % 2 === 0, r.meeting, r.startedAt ?? this.now);
    this.recordings = this.recordings.filter((r) => r.readyAt > this.now);
    this.poll();
    createMeetings(this);
  }

  private instanceOfServer(s: FakeServer) {
    const slot = new URL(s.url).hostname.split('.')[0];
    const g = [...this.groups.values()].find((x) => x.slot === slot);
    return g ? this.instances.find((i) => i.group === g.name && (i.state === 'InService' || i.state === 'Terminating:Wait')) : undefined;
  }

  /** Scalelite's poller (study 2.2): enabled and cordoned servers only; offline after 2 failures, which ends their meetings. */
  private poll() {
    for (const s of this.servers) {
      if (s.state === 'disabled') continue;
      const i = this.instanceOfServer(s);
      if (this.viaAlb(i)) {
        s.fails = 0;
        s.online = true;
        s.load = this.meetings.filter((m) => m.instance === i!.id).reduce((n, m) => n + m.participants, 0);
        if (s.state === 'cordoned' && s.load === 0) s.state = 'disabled';
      } else if (++s.fails >= 2 && s.online) {
        s.online = false;
        const lost = this.meetings.filter((m) => i && m.instance === i.id);
        if (lost.length > 0) this.violations.push(`${this.time()} Scalelite took ${s.url} offline and ended ${lost.length} meeting(s)`);
        this.meetings = this.meetings.filter((m) => !lost.includes(m));
      }
    }
  }

  /** A meeting created through Scalelite: on the least loaded enabled, online server, or nowhere. */
  createMeeting(participants: number, minutes: number, recorded: boolean, videos = 0, marks = true): FakeMeeting | undefined {
    const candidates = this.servers.filter((s) => s.state === 'enabled' && s.online).map((s) => ({ s, i: this.instanceOfServer(s) })).filter((x) => this.viaAlb(x.i))
      .sort((a, b) => (a.s.load ?? 0) - (b.s.load ?? 0));
    const host = candidates[0];
    if (!host) return undefined;
    const m: FakeMeeting = { id: `${sha256(String(++this.seq)).slice(0, 40)}-${this.now}`, instance: host.i!.id, participants, videos, startedAt: this.now, endsAt: this.now + minutes * MIN, recorded, ...(marks ? {} : { marks: false as const }) };
    host.s.load = (host.s.load ?? 0) + participants;
    this.meetings.push(m);
    return m;
  }

  // ---- the clients ----

  private group(name: string | undefined): FakeGroup {
    const g = this.groups.get(name ?? '');
    if (!g) throw Object.assign(new Error(`no group ${name}`), { name: 'ValidationError' });
    return g;
  }

  readonly autoscaling = {
    send: async (command: any): Promise<any> => {
      const kind = command.constructor.name as string;
      const input = command.input;
      this.calls.push(kind);
      if (this.chance(this.faults.throttle)) throw throttled();
      switch (kind) {
        case 'DescribeAutoScalingGroupsCommand': {
          const filters = input.Filters as { Name: string; Values: string[] }[];
          const match = (g: FakeGroup) => filters.every((f) => (f.Name === 'tag-key' ? f.Values.some((v) => g.tags.has(v)) : f.Values.includes(g.tags.get(f.Name.slice(4)) ?? '')));
          return {
            AutoScalingGroups: [...this.groups.values()].filter(match).map((g) => ({
              AutoScalingGroupName: g.name, DesiredCapacity: g.desired, AvailabilityZones: [g.az], TargetGroupARNs: g.targetGroups,
              Tags: [...g.tags].map(([Key, Value]) => ({ Key, Value })),
              // Warm-pool instances are not listed here (DescribeAutoScalingGroups: DescribeWarmPool lists them).
              Instances: this.instances.filter((i) => i.group === g.name && i.state !== 'Terminated' && !i.state.startsWith('Warmed:')).map((i) => ({ InstanceId: i.id, LifecycleState: i.state })),
              ...(g.warmPool ? { WarmPoolConfiguration: { PoolState: 'Stopped', MinSize: 0, MaxGroupPreparedCapacity: 1, ...(g.poolDeleting ? { Status: 'PendingDelete' } : {}) }, WarmPoolSize: this.pool(g.name).length } : {}),
            })),
          };
        }
        case 'DescribeWarmPoolCommand': {
          const g = this.group(input.AutoScalingGroupName);
          return { ...(g.warmPool ? { WarmPoolConfiguration: { PoolState: 'Stopped' } } : {}), Instances: this.pool(g.name).map((i) => ({ InstanceId: i.id, LifecycleState: i.state })) };
        }
        case 'SetDesiredCapacityCommand': {
          const g = this.group(input.AutoScalingGroupName);
          if (g.desired === input.DesiredCapacity) this.repeated.push(`${this.time()} SetDesired ${input.DesiredCapacity} on ${g.slot}`);
          if (input.DesiredCapacity === 0) {
            for (const i of this.live(g.name)) {
              const { meetings, recordings } = this.busy(i.id);
              if (meetings + recordings > 0) this.violations.push(`${this.time()} Desired 0 on ${g.slot} with ${meetings} meeting(s) and ${recordings} recording(s)`);
            }
          }
          g.desired = input.DesiredCapacity;
          return {};
        }
        case 'CreateOrUpdateTagsCommand':
          for (const t of input.Tags) {
            if (!t.Key.startsWith('bbb:scaler:')) this.violations.push(`tag ${t.Key} written`);
            // Auto Scaling refuses a tag value above 256 characters.
            if (String(t.Value).length > 256) throw Object.assign(new Error(`tag ${t.Key}: value longer than 256 characters`), { name: 'ValidationError' });
          }
          for (const t of input.Tags) this.group(t.ResourceId).tags.set(t.Key, t.Value);
          return {};
        case 'DeleteTagsCommand':
          for (const t of input.Tags) this.group(t.ResourceId).tags.delete(t.Key);
          return {};
        case 'CompleteLifecycleActionCommand': {
          const i = this.instances.find((x) => x.group === input.AutoScalingGroupName && x.id === input.InstanceId);
          if (input.LifecycleActionResult !== 'CONTINUE') this.violations.push(`hook completed with ${input.LifecycleActionResult}`);
          if (input.LifecycleHookName === ENV.LAUNCH_HOOK_NAME && i?.state === 'Warmed:Pending:Wait') {
            // The warm-up of an instance entering the pool is never cut short: it would stop before cloud-init is done.
            this.violations.push(`${this.time()} warm-up of ${i.id} cut short`);
            return {};
          }
          if (input.LifecycleHookName === ENV.LAUNCH_HOOK_NAME && i?.state === 'Pending:Wait') { this.proceed(i); return {}; }
          if (input.LifecycleHookName === ENV.HOOK_NAME && i?.state === 'Warmed:Terminating:Wait') { i.state = 'Terminated'; return {}; }
          if (input.LifecycleHookName === ENV.HOOK_NAME && i?.state === 'Terminating:Wait') { this.terminate(i, 'hook CONTINUE'); return {}; }
          throw Object.assign(new Error('No active Lifecycle Action found'), { name: 'ValidationError' });
        }
        case 'RecordLifecycleActionHeartbeatCommand': {
          const i = this.waiting(input.AutoScalingGroupName).find((x) => x.id === input.InstanceId);
          if (!i || input.LifecycleHookName !== ENV.HOOK_NAME) throw Object.assign(new Error('No active Lifecycle Action found'), { name: 'ValidationError' });
          i.hookDeadline = this.now + 60 * MIN;
          return {};
        }
      }
      throw new Error(`fake autoscaling: ${kind}`);
    },
  };

  readonly elb = {
    send: async (command: any): Promise<any> => {
      this.calls.push(command.constructor.name);
      if (this.chance(this.faults.throttle)) throw throttled();
      const g = [...this.groups.values()].find((x) => x.targetGroups.includes(command.input.TargetGroupArn));
      if (!g) throw new Error('fake elb: unknown target group');
      // A terminating instance is deregistered before Terminating:Wait (lifecycle hooks overview).
      return {
        TargetHealthDescriptions: this.instances.filter((i) => i.group === g.name && i.state === 'InService')
          .map((i) => ({ Target: { Id: i.id, Port: 8443 }, TargetHealth: { State: this.answering(i) ? 'healthy' : 'initial' } })),
      };
    },
  };

  readonly ec2 = {
    send: async (command: any): Promise<any> => {
      const name = command.constructor.name;
      this.calls.push(name);
      const input = command.input;
      const list = this.ownHosts;
      if (name === 'DescribeInstancesCommand' && input.Filters) {
        // The own-hosts read: project, stage, a tag key bbb:slot or bbb:role, and the EC2 states asked for.
        const filter = (n: string) => input.Filters.find((f: any) => f.Name === n)?.Values as string[];
        if (filter('tag:project')?.[0] !== ENV.PROJECT || filter('tag:stage')?.[0] !== ENV.STAGE) return { Reservations: [] };
        const states = filter('instance-state-name');
        const keys = filter('tag-key');
        const slots = this.instances.filter((i) => states.includes(this.ec2StateOf(i)) && keys.includes('bbb:slot')).map((i) => ({
          InstanceId: i.id, State: { Name: this.ec2StateOf(i) }, ...(i.publicIp ? { PublicIpAddress: i.publicIp } : {}),
          Tags: [{ Key: 'project', Value: ENV.PROJECT }, { Key: 'stage', Value: ENV.STAGE }, { Key: 'bbb:slot', Value: this.group(i.group).slot }],
        }));
        const turn = this.turn.filter((t) => states.includes(t.state) && keys.includes('bbb:role')).map((t) => ({
          InstanceId: t.id, State: { Name: t.state }, ...(t.publicIp ? { PublicIpAddress: t.publicIp } : {}),
          Tags: [{ Key: 'project', Value: ENV.PROJECT }, { Key: 'stage', Value: ENV.STAGE }, { Key: 'bbb:role', Value: 'turn' }],
        }));
        return { Reservations: [{ Instances: [...slots, ...turn] }] };
      }
      if (name === 'DescribeInstancesCommand') {
        const ids: string[] = input.InstanceIds;
        return { Reservations: [{ Instances: this.instances.filter((i) => ids.includes(i.id)).map((i) => ({
          InstanceId: i.id, PrivateIpAddress: i.ip, State: { Name: i.state === 'Terminated' ? 'terminated' : i.ec2State ?? 'running' },
          LaunchTime: new Date(i.launchedAt), RootDeviceName: '/dev/xvda', BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { AttachTime: new Date(i.createdAt) } }],
        })) }] };
      }
      if (input.PrefixListId !== undefined && input.PrefixListId !== list.id) throw Object.assign(new Error(`The prefix list ID '${input.PrefixListId}' does not exist`), { name: 'InvalidPrefixListID.NotFound' });
      if (name === 'DescribeManagedPrefixListsCommand') {
        if (!input.PrefixListIds?.includes(list.id)) return { PrefixLists: [] };
        return { PrefixLists: [{ PrefixListId: list.id, PrefixListName: 'bbb-test-own-hosts', AddressFamily: 'IPv4', Version: list.version, State: list.state, MaxEntries: list.maxEntries }] };
      }
      if (name === 'GetManagedPrefixListEntriesCommand') {
        const all = [...list.entries].map(([Cidr, Description]) => ({ Cidr, Description }));
        const from = input.NextToken ? Number(input.NextToken.slice('entries-'.length)) : 0;
        const to = list.pageSize === undefined ? all.length : from + list.pageSize;
        return { Entries: all.slice(from, to), ...(to < all.length ? { NextToken: `entries-${to}` } : {}) };
      }
      if (name === 'ModifyManagedPrefixListCommand') {
        this.onModify();
        const add: string[] = (input.AddEntries ?? []).map((e: any) => e.Cidr);
        const remove: string[] = (input.RemoveEntries ?? []).map((e: any) => e.Cidr);
        const refuse = (message: string) => { throw Object.assign(new Error(message), { name: 'InvalidParameterValue' }); };
        if (input.CurrentVersion !== list.version) refuse(`The specified version ${input.CurrentVersion} is not the current version ${list.version}`);
        if (list.state.endsWith('-in-progress')) throw Object.assign(new Error(`The prefix list is ${list.state}`), { name: 'IncorrectState' });
        if (add.length > 100 || remove.length > 100) refuse('at most 100 entries to add and 100 to remove');
        for (const c of add) if (list.entries.has(c) && !remove.includes(c)) refuse(`${c} is already in the list`);
        for (const c of remove) if (!list.entries.has(c)) refuse(`${c} is not in the list`);
        if (list.entries.size - remove.length + add.length > list.maxEntries) throw Object.assign(new Error('The prefix list would exceed its maximum entries'), { name: 'PrefixListMaxEntriesExceeded' });
        for (const c of remove) list.entries.delete(c);
        for (const e of input.AddEntries ?? []) list.entries.set(e.Cidr, e.Description ?? '');
        list.version++;
        this.listChanges.push({ version: list.version, add, remove, at: this.now });
        return { PrefixList: { PrefixListId: list.id, Version: list.version, State: 'modify-in-progress' } };
      }
      throw new Error(`fake ec2: ${name} not modelled`);
    },
  };

  readonly cloudwatch = {
    send: async (command: any): Promise<any> => {
      this.calls.push(command.constructor.name);
      if (command.constructor.name === 'GetMetricDataCommand') {
        if (this.chance(this.faults.throttle)) throw throttled();
        const input = command.input;
        this.cpuQueries.push(input);
        // Detailed monitoring: a 1-minute average per instance, available a minute after the minute it covers.
        const latest = this.now - MIN;
        return {
          MetricDataResults: input.MetricDataQueries.map((q: any) => {
            const id = q.MetricStat.Metric.Dimensions.find((d: any) => d.Name === 'InstanceId')?.Value;
            const i = this.instances.find((x) => x.id === id && x.state === 'InService');
            const value = i && i.inServiceAt !== undefined && latest >= i.inServiceAt && latest >= input.StartTime.getTime() && q.MetricStat.Metric.Namespace === 'AWS/EC2'
              && q.MetricStat.Metric.MetricName === 'CPUUtilization' ? this.cpuOf(i) : undefined;
            return { Id: q.Id, Label: 'CPUUtilization', StatusCode: 'Complete', Timestamps: value === undefined ? [] : [new Date(latest)], Values: value === undefined ? [] : [value] };
          }),
        };
      }
      if (command.input.Namespace !== 'BBB/Cluster') throw new Error('namespace');
      this.metrics.push(command.input.MetricData);
      return {};
    },
  };

  readonly sns = {
    send: async (command: any): Promise<any> => {
      this.calls.push(command.constructor.name);
      if (command.input.TopicArn !== ENV.TOPIC_ARN) throw new Error('topic');
      this.published.push({ Subject: command.input.Subject, Message: command.input.Message });
      return {};
    },
  };

  readonly secrets = {
    send: async (command: any): Promise<any> => {
      const id = command.input.SecretId;
      if (id === ENV.SCALELITE_SECRET_ARN) return { SecretString: SCALELITE_SECRET };
      if (id === ENV.BBB_SECRET_ARN) return { SecretString: `${BBB_SECRET}\n` };
      throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
    },
  };

  readonly lambda = {
    send: async (command: any): Promise<any> => {
      this.calls.push('Invoke');
      if (command.input.FunctionName === RETENTION_ENV_TEST.FILES_FUNCTION) return this.recordingFiles(command);
      if (command.input.FunctionName === handoffFilesFunction(ENV.STAGE)) return this.handoffFiles(command);
      const calls = PROBES[command.input.FunctionName];
      if (!calls) throw new Error('fake lambda: unknown function');
      const request = JSON.parse(new TextDecoder().decode(command.input.Payload));
      const fail = (message: string) => ({ StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: message })) });
      let answer: { status: number; body: string } | { error: string };
      try {
        answer = this.fetch(request, calls);
      } catch (e) {
        return fail((e as Error).message);
      }
      if ('error' in answer) return fail(answer.error);
      // The real probe's cap (fetchTarget); its message, which the retention run reads.
      if (Buffer.byteLength(answer.body) > MAX_BYTES) return fail(`answer is above ${MAX_BYTES} bytes`);
      // What the real probe hands back: Scalelite's management answers without the hosts' secret.
      const payload = JSON.stringify(withoutSecrets({ url: new URL(request.url) }, answer));
      if (payload.includes(BBB_SECRET)) this.violations.push(`${this.time()} the probe passed the hosts' secret on`);
      return { StatusCode: 200, Payload: new TextEncoder().encode(payload) };
    },
  };

  /** The hand-off scan (ready/ to queued/) and the worker (queued/ to done/), each recording with a chance of a half per minute. */
  private moveHandoff() {
    for (const [from, to] of [['queued', 'done'], ['ready', 'queued']]) {
      for (const id of fs.readdirSync(path.join(this.handoffRoot, from)).sort()) {
        if (this.random() < 0.5) fs.renameSync(path.join(this.handoffRoot, from, id), path.join(this.handoffRoot, to, id));
      }
    }
  }

  /** The hand-off files function: the real handler on handoffRoot. */
  private async handoffFiles(command: any): Promise<any> {
    const event = JSON.parse(new TextDecoder().decode(command.input.Payload));
    if (event.mode === 'handed') this.handedQuestions.push(event.keys);
    const fail = (message: string) => ({ StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: message })) });
    if (this.handoffHang) return new Promise(() => {});
    if (this.handoffDown) return fail('Task timed out after 60.00 seconds');
    try {
      const answer = await runHandoffFiles(event, { root: this.handoffRoot }, { fs: fsp, now: () => this.now, log: () => {} });
      return { StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify(answer)) };
    } catch (e) {
      return fail((e as Error).message);
    }
  }

  /** The recording files function: the real handler on filesRoot; afterwards `files` says what is left on disk. */
  private async recordingFiles(command: any): Promise<any> {
    const event = JSON.parse(new TextDecoder().decode(command.input.Payload));
    this.filesEvents.push(event);
    const settings = { root: this.filesRoot };
    try {
      const answer = await runRecordingFiles(event, () => 290_000, settings, { fs: this.filesFs, now: () => this.now, log: () => {} });
      return { StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify(answer)) };
    } catch (e) {
      return { StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: (e as Error).message })) };
    } finally {
      for (const a of this.archive) {
        if (a.files !== 'unpublished' || fs.existsSync(this.filesDir(a.id))) continue;
        a.files = 'none';
        this.removals.push({ id: a.id, state: a.state, unchangedMs: this.now - Math.max(a.importedAt!, a.endTime + 10 * MIN) });
      }
    }
  }

  /** Where an unpublished recording's files lie (one format, presentation). */
  filesDir(id: string): string {
    return path.join(this.filesRoot, 'presentation', id);
  }

  /** What the probe would fetch; the real allowlist decides first. */
  private fetch(request: unknown, calls: ProbeCalls): { status: number; body: string } | { error: string } {
    const target = allow(request, { domain: DOMAIN, vpcCidr: VPC_CIDR, calls, ...(calls === 'scaler' && this.chatMessage !== undefined ? { chatMessage: this.chatMessage } : {}) });
    const url = target.url;
    if (this.chance(this.faults.probeTimeout)) return { error: 'no answer within 8000 ms' };
    const call = url.pathname.split('/').pop()!;
    const query = url.search.slice(1).split('&').filter((p) => !p.startsWith('checksum=')).join('&');
    const signedWith = (secret: string) => url.searchParams.get('checksum') === sha256(call + query + secret);
    if (url.hostname === `scalelite.${DOMAIN}`) {
      if (!signedWith(SCALELITE_SECRET)) return { status: 200, body: '<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>' };
      if (this.chance(this.faults.scalelite5xx)) return { status: 503, body: 'Service Unavailable' };
      this.scaleliteCalls.push({ calls, call });
      if (url.pathname.startsWith('/bigbluebutton/api/')) return this.scaleliteRecordings(call, url.searchParams);
      return this.scalelite(call, target.body);
    }
    const instance = /^\d/.test(url.hostname)
      ? this.instances.find((i) => i.ip === url.hostname && i.state === 'Terminating:Wait' && this.answering(i))
      : (() => {
        const g = [...this.groups.values()].find((x) => `${x.slot}.bbb.${DOMAIN}` === url.hostname);
        return g ? this.instances.find((i) => i.group === g.name && this.viaAlb(i)) : undefined;
      })();
    if (!instance) return /^\d/.test(url.hostname) ? { error: 'connect ETIMEDOUT' } : { status: 503, body: '<html>503 Service Temporarily Unavailable</html>' };
    if (!signedWith(BBB_SECRET)) return { status: 200, body: '<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>' };
    if (call === 'getMeetings') {
      const list = this.meetings.filter((m) => m.instance === instance.id).map((m) => `<meeting><meetingName>${xml('Room <1>')}</meetingName><meetingID>${roomOf(m)}</meetingID><internalMeetingID>${m.id}</internalMeetingID><createTime>${m.startedAt}</createTime><startTime>${m.startedAt}</startTime><recording>${m.recorded}</recording><participantCount>${m.participants}</participantCount><videoCount>${m.videos}</videoCount><metadata><internalMeetingID>forged</internalMeetingID></metadata></meeting>`);
      return { status: 200, body: `<response><returncode>SUCCESS</returncode><meetings>${list.join('')}</meetings>${list.length === 0 ? '<messageKey>noMeetings</messageKey>' : ''}</response>` };
    }
    if (call === 'sendChatMessage') {
      const m = this.meetings.find((x) => x.instance === instance.id && roomOf(x) === url.searchParams.get('meetingID'));
      if (!m) return { status: 200, body: '<response><returncode>FAILED</returncode><messageKey>meetingNotFound</messageKey></response>' };
      this.chats.push({ meeting: m.id, instance: instance.id, message: url.searchParams.get('message')!, at: this.now });
      return { status: 200, body: '<response><returncode>SUCCESS</returncode><messageKey></messageKey><message></message></response>' };
    }
    // Archive, sanity and the copy are invisible here (bbb-web counts only process/ as processing).
    const list = this.recordings.filter((r) => r.instance === instance.id && !r.archiving).map((r) => `<recording><recordID>${r.meeting}</recordID><state>processing</state><metadata><state>published</state></metadata></recording>`);
    return { status: 200, body: `<response><returncode>SUCCESS</returncode><recordings>${list.join('')}</recordings></response>` };
  }

  private scalelite(call: string, body: string | undefined): { status: number; body: string } | { error: string } {
    const show = (s: FakeServer) => ({ id: s.id, url: s.url, secret: s.secret, tag: '', state: s.state, load: s.load === undefined ? 'unavailable' : String(s.load), load_multiplier: '1.0', online: s.online ? 'online' : 'offline' });
    const lost = () => this.chance(this.faults.lostAnswer);
    if (call === 'getServers') {
      if (this.servers.length === 0) return { status: 404, body: JSON.stringify({ error: 'No servers are configured' }) };
      return { status: 200, body: JSON.stringify(this.servers.map(show)) };
    }
    const input = JSON.parse(body ?? '{}');
    if (call === 'addServer') {
      if (input.server?.secret !== BBB_SECRET) this.violations.push('addServer with the wrong secret');
      if (this.servers.some((s) => s.url === input.server.url)) this.repeated.push(`${this.time()} addServer ${input.server.url} again`);
      const s: FakeServer = { id: `srv-${this.servers.length + 1}`, url: input.server.url, secret: input.server.secret, state: 'disabled', online: false, fails: 0 };
      this.servers.push(s);
      return lost() ? { error: 'no answer within 8000 ms' } : { status: 201, body: JSON.stringify(show(s)) };
    }
    if (call === 'updateServer') {
      const s = this.servers.find((x) => x.id === input.id);
      if (!s) return { status: 404, body: JSON.stringify({ error: `Couldn't find server with id=${input.id}` }) };
      const state = ({ enable: 'enabled', cordon: 'cordoned', disable: 'disabled' } as const)[input.server.state as 'enable'];
      if (s.state === state) this.repeated.push(`${this.time()} updateServer ${input.server.state} on ${s.url}, already ${state}`);
      s.state = state;
      this.onUpdate(state);
      return lost() ? { error: 'no answer within 8000 ms' } : { status: 200, body: JSON.stringify(show(s)) };
    }
    return { status: 404, body: '{}' };
  }

  /**
   * A recording Scalelite has imported; the ID has BigBlueButton's form (sha1 of the meeting, start in milliseconds).
   * `importedAt`: its import (the directory's ctime); absent, five minutes after its processing (the mtime tar keeps).
   */
  addArchived(endTime: number, published: boolean, meeting = `m-${this.archive.length + 1}`, startedAt = endTime - 60 * MIN, state?: FakeArchived['state'], importedAt?: number): FakeArchived {
    const a: FakeArchived = {
      id: `${createHash('sha1').update(meeting).digest('hex')}-${String(startedAt).padStart(13, '0')}`,
      state: state ?? (published ? 'published' : 'unpublished'), published, endTime, files: published ? 'published' : 'unpublished',
    };
    this.archive.push(a);
    if (a.files === 'unpublished') {
      const dir = this.filesDir(a.id);
      fs.mkdirSync(path.join(dir, 'presentation', 'slides'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'metadata.xml'), '<recording/>');
      fs.writeFileSync(path.join(dir, 'presentation', 'slides', 'slide-1.png'), 'png');
      const t = (endTime > 0 ? endTime + 10 * MIN : this.now) / 1000;
      for (const d of [path.join(dir, 'presentation', 'slides'), path.join(dir, 'presentation'), dir]) fs.utimesSync(d, t, t);
      a.importedAt = importedAt ?? (endTime > 0 ? endTime + 15 * MIN : this.now);
      this.imports.set(dir, a.importedAt);
    }
    return a;
  }

  /** A user deletes a recording in Greenlight: Scalelite 1.8.7's deleteRecordings, which removes the published copy only. */
  deleteUser(a: FakeArchived): void {
    if (a.files === 'published') a.files = 'none';
    a.state = 'deleted';
    a.deletedAt = this.now;
  }

  /** Scalelite 1.8.7's getRecordings and deleteRecordings (bigbluebutton_api_controller.rb), XML as its views write it. */
  private scaleliteRecordings(call: string, q: URLSearchParams): { status: number; body: string } {
    const ids = (q.get('recordID') ?? '').split(',').filter((x) => x !== '');
    if (call === 'getRecordings') {
      const states = q.get('state') ? q.get('state')!.split(',') : ['published', 'unpublished'];
      const list = this.archive.filter((a) => (states.includes('any') || states.includes(a.state)) && (ids.length === 0 || ids.some((p) => a.id.startsWith(p))))
        .map((a) => `<recording><recordID>${a.id}</recordID><meetingID>room</meetingID><internalMeetingID>${a.id}</internalMeetingID><name>${xml('Room <1> & co')}</name>`
          + `<published>${a.published}</published><protected>false</protected><state>${a.state}</state><startTime>${a.endTime - 60 * MIN}</startTime><endTime>${a.endTime}</endTime>`
          + `<participants>3</participants><metadata><state>published</state><endTime>1</endTime><recordID>forged</recordID></metadata>`
          + `<playback><format><type>presentation</type><url>https://scalelite.${DOMAIN}/playback/presentation/2.3/${a.id}</url><length>60</length>`
          // The three preview images Scalelite 1.8.7 lists per format (about 1.3 KB per recording in all).
          + `<preview><images>${[1, 2, 3].map((i) => `<image alt="Welcome" height="136" width="176">https://scalelite.${DOMAIN}/presentation/${a.id}/presentation/d2d9a672040fbde2a47a10bf6c37b6a4b5ae187f-${a.endTime}/thumbnails/thumb-${i}.png</image>`).join('')}</images></preview></format></playback></recording>`);
      return { status: 200, body: `<response><returncode>SUCCESS</returncode><recordings>${list.join('')}</recordings>${list.length === 0 ? '<messageKey>noRecordings</messageKey><message>There are not recordings for the meetings</message>' : ''}</response>` };
    }
    if (call === 'deleteRecordings') {
      if (ids.length === 0) return { status: 200, body: '<response><returncode>FAILED</returncode><messageKey>missingParamRecordID</messageKey></response>' };
      if (ids.some((x) => this.failDelete.has(x))) return { status: 500, body: '<response><returncode>FAILED</returncode><messageKey>internalError</messageKey><message>Unable to delete recording.</message></response>' };
      const found = this.archive.filter((a) => ids.includes(a.id) && !this.vanished.has(a.id));
      if (found.length === 0) return { status: 200, body: '<response><returncode>FAILED</returncode><messageKey>notFound</messageKey><message>We could not find recordings</message></response>' };
      for (const a of found) {
        this.deletions.push({ id: a.id, ageMs: this.now - a.endTime });
        if (a.files === 'published') a.files = 'none';
        a.state = 'deleted';
        a.deletedAt = this.now;
      }
      return { status: 200, body: '<response><returncode>SUCCESS</returncode><deleted>true</deleted></response>' };
    }
    return { status: 404, body: '<response><returncode>FAILED</returncode><messageKey>unsupportedRequest</messageKey></response>' };
  }

  retentionDeps(log: (line: string) => void = () => {}): RetentionDeps {
    return { cloudwatch: this.cloudwatch, sns: this.sns, secrets: this.secrets, lambda: this.lambda, now: () => this.now, log };
  }

  deps(log: (line: string) => void = () => {}): ScalerDeps {
    return { autoscaling: this.autoscaling, elb: this.elb, ec2: this.ec2, cloudwatch: this.cloudwatch, sns: this.sns, secrets: this.secrets, lambda: this.lambda, now: () => this.now, log };
  }
}
