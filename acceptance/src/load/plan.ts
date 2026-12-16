// The ramp of a distributed run (which bot joins which room when, in which task) and the verdict per ramp step.
// Pure: the orchestrator (orchestrate.ts) feeds it the tasks' log lines and its own readings.
import { type Check, pairTypes, percentile, type Stat, type WindowFacts, windowFacts } from '../core/evaluate.ts';

/** Pure: one bot's row of an LTSAMPLE line: the window facts since the last reading, and the local candidate types
 * of its selected pairs (TURN-2 judges them; the ramp ignores them). */
export const sampleRow = (name: string, room: string, prev: Stat[], now: Stat[]) => ({ name, room, ...windowFacts(prev, now), pairs: pairTypes(now) });

export interface PlanOptions {
  steps: number[]; // cumulative bots per step, like 10, 25, 50, 100, 200
  meetingSize: number;
  botsPerTask: number;
  rampS: number; // seconds between two joins of a step
  holdS: number; // seconds a step holds after its last join
  leadS: number; // seconds from the launch of a step's tasks to its first join
  moderatorLeadS?: number; // seconds a room's guests wait after its moderator's join (default 15)
  firstLaunchAt: number; // epoch ms of the first launch
  /** What a seat of a room sends (a load profile); without it every bot sends camera and sound. */
  media?: (seat: number) => BotMedia;
  /** Seconds over which a step's guests join (a spike), instead of one every rampS. */
  rampWindowS?: number;
  /** The step's new moderators join first, 2 s apart, and its guests moderatorLeadS after the last of them. */
  moderatorsAhead?: boolean;
  /** Saturation: the next step launches this many seconds after the hold of the previous one, once its verdict is in. */
  judgeGapS?: number;
}

/** What a bot sends. Absent fields: camera and microphone on, no screen. */
export interface BotMedia {
  camera?: boolean;
  mic?: boolean; // false: joins audio with the microphone, then mutes it
  screen?: boolean;
}

export interface PlannedBot extends BotMedia {
  name: string;
  room: string;
  role: 'moderator' | 'viewer';
  joinAt: number;
  /** Greenlight's id of the room, filled in by the orchestrator before the launch. */
  friendlyId?: string;
}

export interface PlannedTask {
  step: number;
  no: number;
  bots: PlannedBot[];
}

export interface PlannedStep {
  bots: number; // cumulative
  launchAt: number;
  start: number; // first join
  rampEnd: number; // last join
  end: number; // end of the hold
}

export interface Plan {
  steps: PlannedStep[];
  tasks: PlannedTask[];
  rooms: string[];
  endAt: number;
}

export const roomName = (i: number) => `loadtest-${String(i + 1).padStart(2, '0')}`;

/**
 * Bots fill the rooms in order (room 1 gets bots 1-10, ...); the first bot of a room is its moderator. Each step's new
 * bots join one every rampS seconds (or spread over rampWindowS) and are cut into tasks of botsPerTask. A step's tasks
 * launch leadS before its first join; the next step launches while the previous one holds, or with judgeGapS only
 * after that hold, so that a saturation run can stop before it.
 */
export function computePlan(o: PlanOptions): Plan {
  const steps: PlannedStep[] = [];
  const tasks: PlannedTask[] = [];
  let done = 0;
  let launchAt = o.firstLaunchAt;
  const lead = (o.moderatorLeadS ?? 15) * 1000;
  o.steps.forEach((total, k) => {
    if (total <= done) throw new Error(`step ${k + 1}: ${total} bots is not more than ${done}`);
    const start = launchAt + o.leadS * 1000;
    const seats = Array.from({ length: total - done }, (_, i) => done + i);
    const ahead = o.moderatorsAhead ? seats.filter((i) => i % o.meetingSize === 0) : [];
    const rest = seats.filter((i) => !ahead.includes(i));
    const restStart = ahead.length ? start + (ahead.length - 1) * 2000 + lead : start;
    const gapMs = o.rampWindowS !== undefined ? (o.rampWindowS * 1000) / rest.length : o.rampS * 1000;
    const bots: PlannedBot[] = [];
    const moderatorAt = new Map<string, number>();
    const lastGuestAt = new Map<string, number>();
    for (const i of seats) {
      const seat = i % o.meetingSize;
      const room = roomName(Math.floor(i / o.meetingSize));
      let joinAt = ahead.includes(i) ? start + ahead.indexOf(i) * 2000 : restStart + Math.round(rest.indexOf(i) * gapMs);
      // A guest who comes while the moderator still starts the meeting waits in Greenlight (measured: 33 s on test1).
      const mod = moderatorAt.get(room);
      // The guests held back for their moderator keep the ramp's gap: joined all at once, they loaded the client in one
      // task's Chromium together and took 5.1 to 5.5 s instead of 2.3 to 3.3 s (S1-01c on test1, 2026-11-25).
      if (seat > 0 && mod !== undefined) joinAt = Math.max(joinAt, mod + lead, (lastGuestAt.get(room) ?? -Infinity) + Math.round(gapMs));
      if (seat > 0) lastGuestAt.set(room, joinAt);
      if (seat === 0) moderatorAt.set(room, joinAt);
      bots.push({ name: `${room}-${String(seat).padStart(2, '0')}`, room, role: seat === 0 ? 'moderator' : 'viewer', joinAt, ...o.media?.(seat) });
    }
    for (let i = 0; i < bots.length; i += o.botsPerTask) tasks.push({ step: k, no: tasks.length, bots: bots.slice(i, i + o.botsPerTask) });
    // The last join, not the last bot: a guest who waits for its moderator may join after a later room's first bots.
    const rampEnd = Math.max(...bots.map((b) => b.joinAt));
    const end = rampEnd + o.holdS * 1000;
    steps.push({ bots: total, launchAt, start, rampEnd, end });
    done = total;
    // The next step's tasks start so that its first join comes right after this step's hold.
    launchAt = o.judgeGapS !== undefined ? end + o.judgeGapS * 1000 : end - o.leadS * 1000;
  });
  const last = o.steps[o.steps.length - 1];
  return { steps, tasks, rooms: Array.from({ length: Math.ceil(last / o.meetingSize) }, (_, i) => roomName(i)), endAt: steps[steps.length - 1].end };
}

/** One LTJOIN line of a task. */
export interface JoinRecord {
  name: string;
  room: string;
  role: string;
  task: number;
  joinAt: number;
  joinedAt?: number;
  joinMs?: number;
  audioMs?: number;
  videoMs?: number;
  screenMs?: number; // a presenting bot: ms until the client showed its screen share
  /** The BigBlueButton host whose client the bot reached (SCALE-1: does a new host get meetings). */
  host?: string;
  error?: string;
}

/** One bot in one LTSAMPLE line of a task. */
export interface SampleRecord extends WindowFacts {
  t: number;
  name: string;
  room: string;
  task: number;
}

/** One LTSAMPLE line's load reading of its task. */
export interface TaskLoad {
  t: number;
  task: number;
  cpuPct: number;
}

/** One reading of the orchestrator, once a minute. */
export interface StageReading {
  t: number;
  hosts: number; // running BigBlueButton hosts; -1: not measured (no hostFilter in the target)
  hostCpuMax?: number; // highest one-minute CPU of a host, percent
  postgresCpu?: { t: number; pct: number }[]; // CPU of the hosts' PostgreSQL container per Container Insights minute (t: the minute's start), percent of one vCPU, highest host
  slots?: string[]; // the bbb:slot tags of the running hosts (this repository's stages); absent on other platforms
  scalerFreeSeats?: number; // the scaler's own FreeSeats (CloudWatch BBB/Cluster), lowest of the last 2 minutes; with scaling.stage
  scalerAt?: number; // that value's own metric timestamp (it reaches CloudWatch a minute or more late)
  participants: Record<string, number>; // getMeetings participantCount per room of this run
}

export interface StepLimits {
  joinRatePct: number;
  maxJoinP95Ms: number;
  maxAudioP95Ms: number;
  maxLossP95Pct: number;
  maxJitterP95Ms: number;
  maxRttP95Ms: number;
  receptionPct: number;
  maxHostCpuPct: number;
  maxGeneratorCpuPct: number;
  maxScaleOutMin: number;
  viewerVideoPageSize: number; // cameras a viewer's client shows (BigBlueButton's webcam pagination); 0: all
  seatsPerHost: number;
  reserveSeats: number;
  /** PostgreSQL CPU of a host, percent of one vCPU; undefined: not checked. */
  maxPostgresCpuPct?: number;
  /** A metric that was not measured fails its check (load profiles) instead of passing as "not measured". */
  metricsRequired?: boolean;
}

export const DEFAULT_STEP_LIMITS: StepLimits = {
  joinRatePct: 99,
  maxJoinP95Ms: 30_000,
  maxAudioP95Ms: 20_000,
  maxLossP95Pct: 2,
  maxJitterP95Ms: 30,
  maxRttP95Ms: 250,
  receptionPct: 99,
  maxHostCpuPct: 80,
  maxGeneratorCpuPct: 80,
  maxScaleOutMin: 20,
  viewerVideoPageSize: 5,
  // The scaler values of config/example.json (seatsPerHost 100 since landing S1-01d; test/l2c3.test.ts checks them).
  seatsPerHost: 100,
  reserveSeats: 60,
};

export interface StepVerdict {
  step: number;
  bots: number;
  pass: boolean;
  checks: Check[];
}

const ck = (check: string, pass: boolean, value: unknown, limit: unknown): Check => ({ check, pass, value: String(value), limit: String(limit) });
const fmt = (v: number | undefined, unit: string) => (v === undefined ? 'none' : `${v} ${unit}`);

/** Joined bots of each room at time t (joinedAt at least `settleMs` before t), by name. */
function membersAt(joins: JoinRecord[], t: number, settleMs: number): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const j of joins) if (!j.error && j.joinedAt !== undefined && j.joinedAt <= t - settleMs) m.set(j.room, [...(m.get(j.room) ?? []), j.name]);
  return m;
}

/**
 * The verdict of each step, judged on its hold (from 60 s after its last join to its end). A sample counts for
 * reception when the bot gets sound from every other bot of its room that sends sound, and the picture of every
 * other camera (a viewer: one page of them) and screen, of the bots that had joined one sample interval before.
 */
export function evaluateSteps(plan: Plan, joins: JoinRecord[], samples: SampleRecord[], loads: TaskLoad[], readings: StageReading[], sampleS: number, l: StepLimits = DEFAULT_STEP_LIMITS): StepVerdict[] {
  const byName = new Map(joins.map((j) => [j.name, j]));
  const media = new Map(plan.tasks.flatMap((t) => t.bots).map((b) => [b.name, b]));
  // What a bot should receive from the others: sound of each microphone, a viewer one page of cameras (its client
  // subscribes to no more), a moderator all of them, and every shared screen.
  const want = (name: string, others: string[]) => {
    const of = (o: string): BotMedia => media.get(o) ?? {};
    const cams = others.filter((o) => of(o).camera !== false).length;
    const screens = others.filter((o) => of(o).screen === true).length;
    const page = byName.get(name)?.role === 'moderator' || !l.viewerVideoPageSize ? cams : Math.min(cams, l.viewerVideoPageSize);
    return { audio: others.filter((o) => of(o).mic !== false).length, video: page + screens };
  };
  return plan.steps.map((s, k) => {
    const from = s.rampEnd + 60_000;
    const inHold = <T extends { t: number }>(x: T) => x.t >= from && x.t <= s.end;
    const planned = plan.tasks.filter((t) => t.step <= k).flatMap((t) => t.bots);
    const own = plan.tasks.filter((t) => t.step === k).flatMap((t) => t.bots).map((b) => byName.get(b.name));
    const joined = planned.filter((b) => {
      const j = byName.get(b.name);
      return j && !j.error && j.joinedAt !== undefined && j.joinedAt <= from;
    }).length;
    const joinRate = Math.round((1000 * joined) / planned.length) / 10;
    const joinP95 = percentile(own.map((j) => (j?.error ? undefined : j?.joinMs)), 95);
    const audioP95 = percentile(own.map((j) => (j?.error ? undefined : j?.audioMs)), 95);
    const hold = samples.filter(inHold);
    const received = hold.filter((x) => {
      const w = want(x.name, (membersAt(joins, x.t, sampleS * 1000).get(x.room) ?? []).filter((n) => n !== x.name));
      return x.inAudioWithSound >= w.audio && x.inVideoRising >= w.video;
    }).length;
    const reception = hold.length ? Math.round((1000 * received) / hold.length) / 10 : 0;
    const lossP95 = percentile(hold.map((x) => x.maxLossPct), 95);
    const jitterP95 = percentile(hold.map((x) => x.maxAudioJitterMs), 95);
    const rttP95 = percentile(hold.map((x) => x.maxRttMs), 95);
    const stage = readings.filter(inHold);
    const hostsMeasured = readings.some((r) => r.hosts >= 0);
    const hostCpu = Math.max(-1, ...stage.map((r) => r.hostCpuMax ?? -1));
    // A reading looks 5 minutes back (POSTGRES_WINDOW_MS); only the minutes that start in the hold count, so a join
    // spike of the ramp does not fail the step (V-S1-01c-pgcpu, finding 1).
    const pgCpu = Math.max(-1, ...readings.flatMap((r) => r.postgresCpu ?? []).filter((m) => m.t >= from && m.t < s.end).map((m) => m.pct));
    const genCpu = Math.max(-1, ...loads.filter(inHold).map((x) => x.cpuPct));
    const lastReading = stage[stage.length - 1];
    const members = new Map([...membersAt(joins, lastReading?.t ?? s.end, 0)].map(([room, names]) => [room, names.length]));
    const wrongRooms = lastReading ? [...members].filter(([room, n]) => lastReading.participants[room] !== n).map(([room, n]) => `${room} ${lastReading.participants[room] ?? 0}/${n}`) : ['no reading'];
    const checks = [
      ck('join success rate', joinRate >= l.joinRatePct, `${joinRate} % (${joined} of ${planned.length})`, `>= ${l.joinRatePct} %`),
      ck('time to join, p95', joinP95 !== undefined && joinP95 <= l.maxJoinP95Ms, fmt(joinP95, 'ms'), `<= ${l.maxJoinP95Ms} ms`),
      ck('time to audio, p95', audioP95 !== undefined && audioP95 <= l.maxAudioP95Ms, fmt(audioP95, 'ms'), `<= ${l.maxAudioP95Ms} ms`),
      ck('sound and picture from every other bot', hold.length > 0 && reception >= l.receptionPct, `${reception} % of ${hold.length} samples`, `>= ${l.receptionPct} %`),
      ck('packet loss, p95', lossP95 !== undefined && lossP95 <= l.maxLossP95Pct, fmt(lossP95, '%'), `<= ${l.maxLossP95Pct} %`),
      ck('audio jitter, p95', jitterP95 !== undefined && jitterP95 <= l.maxJitterP95Ms, fmt(jitterP95, 'ms'), `<= ${l.maxJitterP95Ms} ms`),
      ck('round trip time, p95', rttP95 !== undefined && rttP95 <= l.maxRttP95Ms, fmt(rttP95, 'ms'), `<= ${l.maxRttP95Ms} ms`),
      ck('getMeetings counts per room', wrongRooms.length === 0, wrongRooms.join(', ') || 'all rooms match', 'participants = joined bots'),
      hostsMeasured
        ? ck('host CPU, one-minute maximum', hostCpu >= 0 && hostCpu <= l.maxHostCpuPct, hostCpu >= 0 ? `${hostCpu} %` : 'no reading', `<= ${l.maxHostCpuPct} %`)
        : ck('host CPU, one-minute maximum', !l.metricsRequired, 'not measured (no hostFilter in the target)', `<= ${l.maxHostCpuPct} %`),
      ...(l.maxPostgresCpuPct === undefined ? [] : [ck('PostgreSQL CPU of a host, maximum', pgCpu >= 0 && pgCpu <= l.maxPostgresCpuPct, pgCpu >= 0 ? `${pgCpu} % of one vCPU` : 'no reading', `<= ${l.maxPostgresCpuPct} % of one vCPU`)]),
      ck('generator CPU (measurement valid)', genCpu >= 0 && genCpu <= l.maxGeneratorCpuPct, genCpu >= 0 ? `${genCpu} %` : 'no reading', `<= ${l.maxGeneratorCpuPct} %`),
    ];
    return { step: k + 1, bots: s.bots, pass: checks.every((c) => c.pass), checks };
  });
}

/**
 * The pass limits of the load profiles (S1, section 10): join p95 5 s, packet loss p95 2 %, jitter p95 30 ms, host
 * CPU 70 %, PostgreSQL CPU 50 % (read as a share of one vCPU). A metric that was not measured fails its check.
 */
export const PROFILE_LIMITS: Partial<StepLimits> = { maxJoinP95Ms: 5000, maxLossP95Pct: 2, maxJitterP95Ms: 30, maxHostCpuPct: 70, maxPostgresCpuPct: 50, metricsRequired: true };

export interface LoadProfile {
  title: string;
  steps: number[]; // cumulative bots, the default of --steps
  meetingSize: number;
  holdMin: number;
  rampS: number;
  rampWindowS?: number;
  moderatorsAhead?: boolean;
  media: (seat: number) => BotMedia;
}

const listener: BotMedia = { camera: false, mic: false };

/** The three load profiles of S1 (section 10). Each stops at its first failing step (`saturation`). */
export const LOAD_PROFILES = {
  // (1) The moderator presents with camera, sound and screen; every other bot listens with a muted microphone.
  lecture: { title: 'lecture: one camera and a screen, N listeners in one meeting', steps: [25, 50, 100, 150, 200], meetingSize: 200, holdMin: 10, rampS: 2, media: (seat: number) => (seat === 0 ? { camera: true, mic: true, screen: true } : listener) },
  // (2) Meetings of 15, two more per step up to 10; the first 5 bots of each send camera and sound.
  groups: { title: 'groups: 10 meetings of 15 with 5 cameras each', steps: [30, 60, 90, 120, 150], meetingSize: 15, holdMin: 10, rampS: 2, media: (seat: number) => (seat < 5 ? { camera: true, mic: true } : listener) },
  // (3) The 5 moderators start their meetings first; then 100 guests join within 60 s.
  spike: { title: 'spike: 100 joins in 60 s', steps: [105], meetingSize: 21, holdMin: 5, rampS: 2, rampWindowS: 60, moderatorsAhead: true, media: (seat: number) => (seat === 0 ? { camera: true, mic: true } : listener) },
} satisfies Record<string, LoadProfile>;
export type LoadProfileName = keyof typeof LOAD_PROFILES;

/** Seconds between the end of a step's hold and the next step's launch in a profile run: the last sample lines reach
 * the log group and the step is judged before more bots come. */
export const judgeGapS = (sampleS: number) => sampleS + 30;

/** The plan options a load profile sets (the orchestrator adds the steps, sizes and times of its flags). */
export const profileOptions = (p: LoadProfile, sampleS: number): Partial<PlanOptions> => ({ media: p.media, rampWindowS: p.rampWindowS, moderatorsAhead: p.moderatorsAhead, judgeGapS: judgeGapS(sampleS) });

export interface Saturation {
  stepsRun: number; // the steps that count: a profile run stops after its first failing step
  firstFailingStep?: number;
  firstViolation: string[]; // the failed checks of that step: the first bottleneck
  passedBots: number; // the bots of the last step that passed
  hosts?: number; // the BigBlueButton hosts that carried the joins of that step's bots (the `host` of their LTJOIN lines)
  seatsPerHost?: number; // passedBots / hosts, rounded down
}

/**
 * Pure: where a profile run stops (after the first step that failed) and what the last passing step carried. The hosts
 * are those its bots' joins reached, not the hosts that ran: a host the scaler started without a meeting carried none.
 */
export function saturation(plan: Plan, verdicts: StepVerdict[], joins: JoinRecord[]): Saturation {
  const k = verdicts.findIndex((v) => !v.pass);
  const passed = k < 0 ? verdicts : verdicts.slice(0, k);
  const last = passed[passed.length - 1];
  const names = new Set(last ? plan.tasks.filter((t) => t.step < last.step).flatMap((t) => t.bots.map((b) => b.name)) : []);
  const hosts = new Set(joins.filter((j) => names.has(j.name) && !j.error && j.host).map((j) => j.host)).size;
  return {
    stepsRun: k < 0 ? verdicts.length : k + 1,
    ...(k >= 0 ? { firstFailingStep: k + 1 } : {}),
    firstViolation: k >= 0 ? verdicts[k].checks.filter((c) => !c.pass).map((c) => `${c.check} = ${c.value} (limit ${c.limit})`) : [],
    passedBots: last?.bots ?? 0,
    ...(last && hosts > 0 ? { hosts, seatsPerHost: Math.floor(last.bots / hosts) } : {}),
  };
}

/** The container of the BigBlueButton host's PostgreSQL in both lines (cdk/lib/bbb-slot-generation.ts, slots.tf). */
export const POSTGRES_CONTAINER = 'postgres';

/** How far back a reading looks for the PostgreSQL container's Container Insights events (orchestrate.ts). */
export const POSTGRES_WINDOW_MS = 300_000;

/** Pure: per minute (the event's timestamp, the start of its minute) the highest CpuUtilized (CPU units, 1024 = 1
 * vCPU) of the Container Insights performance events of the PostgreSQL container, in percent of one vCPU, oldest
 * first; empty when no such event is there. */
export function postgresCpuPct(events: { timestamp?: number; message?: string }[]): { t: number; pct: number }[] {
  const byMinute = new Map<number, number>();
  for (const { timestamp, message } of events) {
    try {
      const e = JSON.parse(message ?? '') as { Type?: string; ContainerName?: string; CpuUtilized?: unknown };
      if (e.Type === 'Container' && e.ContainerName === POSTGRES_CONTAINER && typeof e.CpuUtilized === 'number' && typeof timestamp === 'number') byMinute.set(timestamp, Math.max(byMinute.get(timestamp) ?? 0, e.CpuUtilized));
    } catch {
      // not an event of Container Insights
    }
  }
  return [...byMinute].sort((a, b) => a[0] - b[0]).map(([t, cpu]) => ({ t, pct: Math.round((100 * cpu) / 1024) }));
}

/**
 * The scaler's values of the target (scaling) where it names them, else the orchestrator's flags. SCALE-1's limit is
 * the scaler's startTimeoutMin.
 */
export function scalingLimits(scaling: { seatsPerHost?: number; reserveSeats?: number; startTimeoutMin?: number } | undefined, flags: { seatsPerHost?: number; reserveSeats?: number }, l: StepLimits = DEFAULT_STEP_LIMITS): StepLimits {
  return {
    ...l,
    seatsPerHost: scaling?.seatsPerHost ?? flags.seatsPerHost ?? l.seatsPerHost,
    reserveSeats: scaling?.reserveSeats ?? flags.reserveSeats ?? l.reserveSeats,
    maxScaleOutMin: scaling?.startTimeoutMin ?? l.maxScaleOutMin,
  };
}

/**
 * Pure: SCALE-1's trigger and the scale-out after it, shared by the verdict and by the orchestrator (which starts the
 * probe rooms once the scale-out is seen). With `scalerSeats` (scaling.stage) the free seats are only the scaler's; a
 * reading without that value or without a host count never triggers, and the scaler compares with <. The scaler's value
 * reaches CloudWatch a minute or more late, when the host it caused may already run: the hosts before the scale-out are
 * those of the last reading at or before the metric's own timestamp. `short` is -1 when the seats never fell short;
 * `grown` is the first later reading with more hosts.
 */
export function scaleOutRise(readings: StageReading[], l: StepLimits = DEFAULT_STEP_LIMITS, o: { scalerSeats?: boolean } = {}) {
  const total = (r: StageReading) => Object.values(r.participants).reduce((a, b) => a + b, 0);
  const scalerSeats = !!o.scalerSeats;
  const free = (r: StageReading) => (scalerSeats ? r.scalerFreeSeats : r.hosts * l.seatsPerHost - total(r));
  const source = scalerSeats ? "the scaler's free seats" : 'the free seats by participants';
  const short = readings.findIndex((r) => r.hosts >= 0 && free(r) !== undefined && (free(r) as number) < l.reserveSeats);
  if (short < 0) return { free, source, short, since: 0, at: undefined, grown: undefined };
  const trigger = readings[short];
  const since = scalerSeats && trigger.scalerAt !== undefined ? trigger.scalerAt : trigger.t;
  const at = readings.slice(0, short + 1).reverse().find((r) => r.hosts >= 0 && r.t <= since) ?? trigger;
  const grown = readings.slice(readings.indexOf(at)).find((r) => r.hosts > at.hosts);
  return { free, source, short, since, at, grown };
}

/**
 * SCALE-1's probe rooms: Scalelite keeps a meeting on the server it was first placed on, so rooms that started before
 * the scale-out never show that the new host gets meetings. The load run starts these rooms only once it has seen the
 * scale-out; Scalelite places their meetings on the server with the lowest load, the new host.
 */
export const PROBE_ROOMS = ['loadtest-probe-01', 'loadtest-probe-02'];

/** Pure: the probe task: per probe room a moderator, and a viewer `moderatorLeadS` later, from `joinAt` on. */
export function probeTask(no: number, joinAt: number, moderatorLeadS = 15): PlannedTask {
  const bots = PROBE_ROOMS.flatMap((room, i): PlannedBot[] => [
    { name: `${room}-00`, room, role: 'moderator', joinAt: joinAt + i * 2000 },
    { name: `${room}-01`, room, role: 'viewer', joinAt: joinAt + i * 2000 + moderatorLeadS * 1000 },
  ]);
  return { step: -1, no, bots };
}

/**
 * SCALE-1, judged on the scaler's own trigger: the first reading where the free seats fell below reserveSeats. The free
 * seats are the scaler's (its FreeSeats metric, from Scalelite's load, which counts more than participants) when the
 * readings have them, otherwise hosts × seatsPerHost − participants. From that reading on: a new host runs within
 * startTimeoutMin, a bot that joined after it came reached a new host (the new host gets meetings), and no join failed.
 * With slot tags a new host is a slot that ran after the rise and not at the trigger; without them, a host no bot had
 * reached before. A run whose free seats never fell short fails: it did not exercise scale-out. Undefined only when the
 * hosts were not measured.
 */
export function scaleOut(readings: StageReading[], l: StepLimits = DEFAULT_STEP_LIMITS, joins: JoinRecord[] = [], o: { scalerSeats?: boolean } = {}): Check | undefined {
  if (!readings.some((r) => r.hosts >= 0)) return undefined;
  const title = 'SCALE-1 scale-out after the free seats fell below the reserve';
  const limit = `new host within ${l.maxScaleOutMin} min, it gets meetings, no join fails`;
  const scalerSeats = !!o.scalerSeats;
  if (scalerSeats && !readings.some((r) => r.scalerFreeSeats !== undefined)) {
    return ck(title, false, "not checked: the scaler's FreeSeats could not be read at any reading (scaling.stage, cloudwatch:GetMetricData)", limit);
  }
  const { free, source, short, since, at, grown } = scaleOutRise(readings, l, o);
  if (short < 0) {
    const lowest = Math.min(...readings.filter((r) => r.hosts >= 0).map((r) => free(r) ?? Infinity));
    return ck(title, false, `not exercised: ${source} never fell below ${l.reserveSeats} (lowest ${Number.isFinite(lowest) ? lowest : 'unknown'})`, limit);
  }
  const trigger = readings[short];
  const before = (at as StageReading).hosts;
  const minutes = grown ? Math.round((grown.t - since) / 6000) / 10 : undefined;
  const ok = joins.filter((j) => !j.error && j.host && j.joinedAt !== undefined);
  const failed = joins.filter((j) => j.error && j.joinAt >= since);
  const old = (at as StageReading).slots;
  const newSlots = new Set(old && grown?.slots ? readings.slice(readings.indexOf(grown)).flatMap((r) => r.slots ?? []).filter((s) => !old.includes(s)) : []);
  const seen = new Set(ok.filter((j) => grown && (j.joinedAt as number) < grown.t).map((j) => j.host));
  const isNew = (host: string) => (old && grown?.slots ? newSlots.has(host.split('.')[0]) : !seen.has(host));
  const fresh = grown ? [...new Set(ok.filter((j) => (j.joinedAt as number) >= grown.t && isNew(j.host as string)).map((j) => j.host))] : [];
  const problems = [
    ...(minutes === undefined ? [`no new host (${before} hosts)`] : minutes > l.maxScaleOutMin ? [`the new host came after ${minutes} min`] : []),
    ...(grown && !fresh.length ? ['no bot joined on a new host after it came'] : []),
    ...(failed.length ? [`${failed.length} join(s) failed after the trigger`] : []),
  ];
  const cause = `${source} ${free(trigger)} < ${l.reserveSeats}`;
  const value = minutes === undefined ? `${cause}; no new host (${before} hosts)` : `${cause}; ${minutes} min, ${before} -> ${grown?.hosts} hosts; ${fresh.length ? `new meetings on ${fresh.join(', ')}` : 'no meeting on a new host'}`;
  return ck(title, !problems.length, problems.length && failed.length ? `${value}; ${failed.length} join(s) failed after the trigger` : value, limit);
}

export interface ScaleInInput {
  /** Readings of the scale-in phase only (after the other bots left). */
  readings: StageReading[];
  /** Samples of the sentinel bots in that phase. */
  samples: SampleRecord[];
  sentinels: { name: string; role: string; joined: boolean }[];
  room: string;
  minHosts: number;
  viewerVideoPageSize: number;
  /** Why the phase ended early (the sentinel task stopped, an error), if it did. */
  stopped?: string;
}

/**
 * SCALE-2: while every other bot is gone and hosts are released, the sentinel bots stay in their meeting: every one
 * of their samples has sound and picture from each other sentinel, getMeetings counts at least the sentinels in their
 * room at every reading, and the host count comes down to minHosts. Undefined: there was nothing to release (the
 * phase began at minHosts or below, or the hosts were not measured).
 */
export function judgeScaleIn(x: ScaleInInput): Check | undefined {
  const first = x.readings[0];
  const title = 'SCALE-2 scale-in without loss';
  const limit = `sentinels keep sound and picture, hosts down to ${x.minHosts}`;
  if (!first) return x.stopped ? ck(title, false, `the phase ended before its first reading: ${x.stopped}`, limit) : undefined;
  if (first.hosts < 0) return ck(title, false, 'the host count could not be read', limit);
  if (first.hosts <= x.minHosts) return undefined;
  const n = x.sentinels.length;
  const problems: string[] = [];
  if (x.stopped) problems.push(`the phase ended early: ${x.stopped}`);
  for (const s of x.sentinels.filter((b) => !b.joined)) problems.push(`sentinel ${s.name} never joined`);
  const want = (name: string) => (x.sentinels.find((s) => s.name === name)?.role === 'moderator' || !x.viewerVideoPageSize ? n - 1 : Math.min(n - 1, x.viewerVideoPageSize));
  const bad = x.samples.filter((s) => s.inAudioWithSound < n - 1 || s.inVideoRising < want(s.name));
  for (const s of x.sentinels) if (!x.samples.some((p) => p.name === s.name)) problems.push(`sentinel ${s.name} wrote no sample`);
  if (bad.length) problems.push(`${bad.length} of ${x.samples.length} sentinel samples lack sound or picture (first ${bad[0].name})`);
  const counted = x.readings.map((r) => r.participants[x.room] ?? 0);
  if (counted.some((c) => c < n)) problems.push(`getMeetings counted ${Math.min(...counted)} of ${n} sentinels in ${x.room}`);
  const down = x.readings.find((r) => r.hosts >= 0 && r.hosts <= x.minHosts);
  if (!down) problems.push(`hosts did not come down to ${x.minHosts} (last ${x.readings[x.readings.length - 1].hosts})`);
  const minutes = down ? Math.round((down.t - first.t) / 6000) / 10 : undefined;
  const value = `${first.hosts} -> ${down ? `${down.hosts} hosts in ${minutes} min` : `${x.readings[x.readings.length - 1].hosts} hosts`}; ${x.samples.length - bad.length} of ${x.samples.length} sentinel samples with sound and picture`;
  return ck(title, !problems.length, problems.length ? `${value}; ${problems.join('; ')}` : value, limit);
}

/**
 * Pure: the instances that serve the stage. An instance of an Auto Scaling warm pool runs while it warms up (about 2
 * minutes per refill on test1, 2026-11-19) and is in EC2 state running, but it is not in service: its lifecycle state
 * starts with "Warmed:". An instance Auto Scaling does not know (another platform) counts.
 */
export const servingInstances = <T extends { id: string }>(instances: T[], lifecycle: Record<string, string | undefined>): T[] =>
  instances.filter((i) => !(lifecycle[i.id] ?? '').startsWith('Warmed:'));

/** The VPC quota "Inbound or outbound rules per security group" in Service Quotas; read at run time (AWS default 60). */
export const RULE_QUOTA = { ServiceCode: 'vpc', QuotaCode: 'L-0EA8095F' } as const;

/**
 * Pure: the rule quota of the account from Service Quotas' two answers: the applied value, else the AWS default (an
 * account may only raise the quota, so the default never admits more than the account has). Undefined when neither
 * is a whole number of at least 1: the run cannot know how much room the groups have.
 */
export function ruleQuota(applied: number | undefined, awsDefault: number | undefined): number | undefined {
  for (const v of [applied, awsDefault]) if (v !== undefined && Number.isInteger(v) && v >= 1) return v;
  return undefined;
}

/**
 * What one security group uses of its rule quota: 1 per inbound rule, and the prefix list's maxEntries for a rule whose
 * source is a prefix list. `ownList`: the generator's list; when no rule references it yet (before the deploy), its
 * maxEntries is added, because the deploy adds that rule.
 */
export function quotaUse(rules: { prefixListId?: string }[], maxEntries: Record<string, number>, ownList: { id?: string; maxEntries: number }): number {
  let use = rules.reduce((n, r) => n + (r.prefixListId ? (maxEntries[r.prefixListId] ?? 1) : 1), 0);
  if (!ownList.id || !rules.some((r) => r.prefixListId === ownList.id)) use += ownList.maxEntries;
  return use;
}

/** Security groups that `admit` names more than once (each entry is one rule of maxTasks on its group). */
export function duplicateGroups(admit: { securityGroupId: string }[]): string[] {
  const ids = admit.map((x) => x.securityGroupId);
  return [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
}

/**
 * The handler of SIGINT and SIGTERM: the first signal runs the cleanup and then exits with 1; every later signal only
 * says that the cleanup runs, so that a second Ctrl-C cannot cut it short.
 */
export function signalHandler(cleanup: (why: string) => Promise<void>, exit: (code: number) => void, notify: (message: string) => void): (signal: string) => void {
  let running: Promise<void> | undefined;
  return (signal) => {
    if (running) {
      notify(`${signal}: the cleanup is running (stopping tasks, ending meetings, emptying the prefix list); please wait`);
      return;
    }
    running = cleanup(signal).finally(() => exit(1));
  };
}
