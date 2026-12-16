import type { Action, BrokenReason, Day, MaintenanceConfig, MaintenanceWindow, Metrics, Observation, ScalerParams, ServerObservation, SlotObservation, SlotTags, TagUpdate } from './scaler-types.ts';
import { CHAT_MAX, DAYS, NOTIFIED_MAX, parseRecordEntry, recordEntry, TAG_VALUE_MAX } from './scaler-types.ts';

/**
 * The scaler's decision core: the observed state in, the steps out. No I/O.
 *
 * - Deterministic: the same observation, parameters and time give the same steps in the same order.
 * - Idempotent: on the state its own steps produce, at the same time, it returns only PutMetrics. To get there,
 *   every step is applied at once to a working copy of the observation, and each later rule reads that copy.
 * - Nobody leaves a meeting because of it: a host is released (Disable, Desired 0, hook CONTINUE) only when its own
 *   API reports no meeting and no recording in processing since quietMin, or when it is gone. A serving host is gone
 *   when its API is silent, its target is unhealthy in every target group, Scalelite does not report it online and its
 *   CPU (when known) is below cpuTargetPercent, for offlineBrokenMin; at most one such host is marked BROKEN per run,
 *   and none while two or more and more than half of the serving hosts look gone at once (a fault they share).
 *   A host in its termination hook is gone only when EC2 reports it stopped or terminated, or after
 *   SILENT_RELEASE_HOURS without an answer. No step ends a meeting.
 * - One host leaves at a time: at most one scale-in per run (cordon an ACTIVE host, or release a drained one), and
 *   none while another host is still being released. A host draining for longer than drainNotifyHours no longer holds
 *   the scale-in and the generation change back; it still leaves only when idle. A start for load starts as
 *   many hosts as the missing seats need; otherwise only the schedule minimum starts more than one. Never
 *   more than maxHosts slots with desired capacity 1, but one more while a host of another generation serves (the
 *   generation change below).
 * - A host starts only in a slot gN-k with k up to maxHosts, the slots of the configuration (landing F11).
 * - A generation change: hosts start only in the active generation, p.generation from the config (not
 *   the highest number, so that a change can go back). While a host of another generation serves, the hosts change
 *   one after the other: a replacement starts in the active generation (rule 9a, up to maxHosts + 1); once it is ACTIVE
 *   and one host less still leaves more than reserveSeats, the old host with the fewest participants is cordoned (9b)
 *   and leaves like any drained host. An old host in its termination hook first gets desired 0, so that Auto Scaling
 *   starts no old host in its place (9c). A cordoned old host comes back only when seats are short and no slot of the
 *   active generation can start (9d).
 * - Scalelite unreachable: no scale-in, no release, no Scalelite step; a start only for the minimum or the CPU signal.
 * - Maintenance (rule 10, only with p.maintenance and only inside one of its windows): a host of the active generation
 *   whose instance first started hostMaxAgeHours ago or earlier is aged, and the rules above treat it like a host of
 *   another generation, one at a time: when the seats without it are short of a surplus, a replacement starts in a free
 *   slot of the active generation (10a, up to maxHosts, never during a generation change); once a host that is not
 *   aged is ACTIVE beside it and one host less still leaves more than reserveSeats, it is cordoned without
 *   scaleInHoldMin, aged ones first (10b, the same step as 9b); cordoned, it comes back only when seats are short and no
 *   slot can start (10c, as 9d). It leaves like any drained host, also after the window. Outside the windows and
 *   without the block every rule reads as before. With maintenance.chatMessage, the cordon of an aged host posts it
 *   once into the public chat of each of its meetings (10e).
 * - A lifecycle action that holds nobody is completed at once: the warm-up hook of an instance entering
 *   service, and the termination hook of a warm-pool instance (it never joined the cluster). A warm-pool instance is
 *   never capacity; it only makes its slot the first choice for a start for load. A start for the
 *   minimum leaves a warm slot off, and a scale-in lets a warm slot go first among equals, so that its pool refills.
 */

export type SlotState = 'OFF' | 'STARTING' | 'READY' | 'ACTIVE' | 'CORDONED' | 'RETIRING' | 'TERMINATING' | 'BROKEN';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SLOT_NAME = /^g([1-9][0-9]*)-([1-9][0-9]*)$/;
/**
 * A host in its termination hook whose API has not answered for this long is released all the same: the
 * probe's own failures (a throttle, a function error) look the same as a silent host, so a short silence never
 * releases it. The hook holds an instance 48 hours at most; drain-too-long mails long before.
 * shortcut: a fixed bound, not a config field (the schema stays as it is); make it one if a stage needs another.
 */
export const SILENT_RELEASE_HOURS = 6;
/**
 * recording.offHost only (landing S1-06j): a record key whose meeting ended this long ago and that is still not in the
 * hand-off counts in HandoffSlow (alarm recording-handoff-slow). Measured on test1 (REC-1): ready/ 3 to 7 s after the
 * end, norecord/ 6 to 15 s after archive, plus one scaler run of 60 s. A dead recording_norecord, a hand-off that hangs
 * or a broken release shows here long before recording.handoffHoldMin runs out, and on a serving host too.
 * shortcut: a fixed bound, not a config field (the schema stays as it is); make it one if a stage needs another.
 */
export const HANDOFF_SLOW_MIN = 10;

/** Generation and slot number of gN-k; any other name is a bug in the observation and throws. */
export function slotNumbers(slot: string): { generation: number; index: number } {
  const m = SLOT_NAME.exec(slot);
  if (!m) throw new Error(`not a slot name: ${JSON.stringify(slot)}`);
  return { generation: Number(m[1]), index: Number(m[2]) };
}

/** The state of one slot. With Scalelite unreachable, a slot with a healthy target counts as ACTIVE. */
export function classify(o: SlotObservation, scaleliteReachable: boolean, p: ScalerParams, now: number): SlotState {
  const lifecycle = o.instance?.lifecycle;
  if (lifecycle === 'Terminating:Wait' || lifecycle === 'Terminating') return 'TERMINATING';
  if (o.desired === 0) {
    if (o.instance) return 'RETIRING';
    return o.tags.brokenAt !== undefined && now - o.tags.brokenAt < p.brokenCooldownMin * MINUTE ? 'BROKEN' : 'OFF';
  }
  const server = scaleliteReachable ? o.server : undefined;
  if (server?.state === 'cordoned' || (server?.state !== 'enabled' && o.tags.drainSince !== undefined)) return 'CORDONED';
  if (!scaleliteReachable) return o.targetHealthy ? 'ACTIVE' : 'STARTING';
  // Enabled but not online while the host answers: Scalelite has not polled it yet (every 60 s).
  if (server?.state === 'enabled') return !server.online && o.bbb ? 'READY' : 'ACTIVE';
  return o.targetHealthy ? 'READY' : 'STARTING';
}

/** The fewest hosts at `now`: bbb.minHosts, raised by each schedule window covering the local weekday and hour. */
export function minimumHosts(p: ScalerParams, now: number): number {
  const { day, hour } = localTime(p.minHostsSchedule.timeZone, now);
  let minimum = p.minHosts;
  for (const w of p.minHostsSchedule.windows) {
    if (day !== undefined && w.days.includes(day) && hour >= w.fromHour && hour < w.toHour) minimum = Math.max(minimum, w.minHosts);
  }
  return Math.min(minimum, p.maxHosts);
}

/** Weekday and hour at `now` in `timeZone`. */
function localTime(timeZone: string, now: number): { day: Day | undefined; hour: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now));
  const weekday = parts.find((x) => x.type === 'weekday')?.value.toLowerCase();
  return { day: DAYS.find((d) => d === weekday), hour: Number(parts.find((x) => x.type === 'hour')?.value) };
}

/** Whether `now` lies in one of the maintenance windows (local weekday and hour of maintenance.timeZone). */
export function inMaintenanceWindow(m: MaintenanceConfig, now: number): boolean {
  const { day, hour } = localTime(m.timeZone, now);
  return m.windows.some((w) => day !== undefined && w.days.includes(day) && hour >= w.fromHour && hour < w.toHour);
}

/**
 * The longest stretch of whole hours of a week outside every maintenance window, the week taken as a ring: the most a
 * host waits for its next window. Daily 02:00 to 05:00 gives 21. Local hours; a change of daylight saving time moves
 * a window by an hour, which this bound does not count.
 */
export function maintenanceGapHours(windows: readonly MaintenanceWindow[]): number {
  const open = new Array<boolean>(7 * 24).fill(false);
  for (const w of windows) for (const d of w.days) for (let h = w.fromHour; h < w.toHour; h++) open[DAYS.indexOf(d) * 24 + h] = true;
  let longest = 0;
  let run = 0;
  for (let i = 0; i < 2 * open.length; i++) longest = Math.max(longest, (run = open[i % open.length] ? 0 : run + 1));
  return Math.min(longest, open.length);
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
interface Slot {
  /** The working copy: the observation with this run's steps applied. */
  readonly o: Mutable<Omit<SlotObservation, 'tags'>> & { tags: Mutable<SlotTags> };
  readonly original: SlotTags;
  readonly generation: number;
  readonly index: number;
  readonly active: boolean; // of the active generation
  readonly steps: Action[];
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const average = (xs: readonly number[]) => (xs.length === 0 ? undefined : sum(xs) / xs.length);
const least = (xs: readonly number[]) => (xs.length === 0 ? undefined : Math.min(...xs));
const participantsOf = (s: Slot) => sum(s.o.bbb?.meetings.map((m) => m.participants) ?? []);
const TAG_KEYS = ['startedAt', 'drainSince', 'idleSince', 'offlineSince', 'heartbeatAt', 'brokenAt', 'notified', 'recordings'] as const satisfies readonly (keyof SlotTags)[];
const CLEAR_ALL: TagUpdate = Object.fromEntries(TAG_KEYS.map((k) => [k, null]));

/** `note` receives a line for the log about a rule that held back on purpose (the common-mode hold of step 1). */
export function decide(observation: Observation, p: ScalerParams, now: number, note: (line: string) => void = () => {}): Action[] {
  const known = observation.scaleliteReachable;
  const marks = observation.marks;
  const activeGeneration = slotNumbers(`${p.generation}-1`).generation;
  const minimum = minimumHosts(p, now);
  const slots: Slot[] = observation.slots
    .map((o) => ({
      o: { ...o, tags: { ...o.tags } },
      original: o.tags,
      ...slotNumbers(o.slot),
      active: slotNumbers(o.slot).generation === activeGeneration,
      steps: [] as Action[],
    }))
    .sort((a, b) => a.generation - b.generation || a.index - b.index);

  const state = (s: Slot) => classify(s.o, known, p, now);
  // Landing F11 (PE2b finding F5): a host starts only in a slot of the configuration, gN-1 to gN-<maxHosts>. Platform
  // eks keeps the Deployment of a slot that left it (the applier deletes nothing), and its target groups are gone.
  const canStart = (s: Slot) => s.active && s.index <= p.maxHosts && state(s) === 'OFF';
  // Rule 10: inside a maintenance window, an old host of the active generation is replaced like a host of another one.
  const maintenance = p.maintenance;
  const rotating = maintenance !== undefined && inMaintenanceWindow(maintenance, now);
  // Platform eks (landing E07): from urgentAgeHours on, a node is aged outside a window too (EKS Auto Mode begins to end
  // it at eks.nodeMaxAgeHours; since landing F16 Karpenter deletes its pod at eks.nodeMaxAgeHours plus
  // eks.forcedDrainHours and the node lives at most eks.nodeMaxAgeHours plus twice eks.forcedDrainHours, eks-design.md
  // 16.3). Absent (platform ecs): only inside a window.
  const urgent = p.urgentAgeHours;
  const aged = (s: Slot) => s.active && s.o.launchedAt !== undefined
    && ((rotating && now - s.o.launchedAt >= maintenance!.hostMaxAgeHours * HOUR) || (urgent !== undefined && now - s.o.launchedAt >= urgent * HOUR));
  /** Of the active generation and not aged: the hosts the cluster keeps. */
  const current = (s: Slot) => s.active && !aged(s);
  const setServer = (s: Slot, server: ServerObservation) => { s.o.server = server; };
  /** Records a step and applies it to the working copy. */
  const step = (s: Slot, action: Action) => {
    s.steps.push(action);
    if (action.kind === 'SetDesired') s.o.desired = action.desired;
    if (action.kind === 'AddServer') setServer(s, { state: 'disabled', online: false, load: 0 });
    if (action.kind === 'Enable') setServer(s, { ...s.o.server!, state: 'enabled' });
    if (action.kind === 'Cordon') setServer(s, { ...s.o.server!, state: 'cordoned' });
    if (action.kind === 'Disable') setServer(s, { ...s.o.server!, state: 'disabled' });
    // Landing F16: the released host's targets go with it. On ECS a host in the termination hook is out of its target
    // groups already; on eks a pod on a node being ended is still in them, and a later rule (rejoin) must not take the
    // slot for a serving host in the same run.
    if (action.kind === 'CompleteHook') Object.assign(s.o, { instance: undefined, targetHealthy: false, anyTargetHealthy: false });
    // ProceedHook changes nothing a later rule reads: no rule looks at Pending:Wait or warmWaiting again.
  };
  const tag = (s: Slot, update: TagUpdate) => {
    for (const [key, value] of Object.entries(update) as [keyof SlotTags, never][]) {
      if (value === null) delete s.o.tags[key];
      else s.o.tags[key] = value;
    }
  };
  const empty = (s: Slot) => s.o.bbb !== undefined && s.o.bbb.meetings.length === 0 && s.o.bbb.processingRecordings === 0;
  const quietOver = (s: Slot) => s.o.tags.idleSince === undefined || now - s.o.tags.idleSince >= p.quietMin * MINUTE;
  // recording.offHost (landing S1-06d): archive, sanity and the copy to ready/ run on the host after the meeting, and
  // the host's API shows none of them (bbb-web counts only process/ as processing). The host's record entries, in its
  // tag and on its meetings, whose keys the hand-off does not hold yet; all of them while the hand-off is unknown.
  // Landing S1-06e: an entry gets the minute its meeting was first seen ended (only while the host answers, so that an
  // unknown host stamps nothing), and leaves recordingHoldMin after it: a meeting whose hand-off never comes (archived
  // without a marker, a failed copy) no longer fills the tag.
  const hold = p.recordingHoldMin;
  const entriesOf = (o: Pick<SlotObservation, 'tags' | 'bbb' | 'handedOff'>): { entries: string[]; aged: boolean; slow: string[] } => {
    if (hold === undefined) return { entries: [], aged: false, slow: [] };
    const running = o.bbb ? new Set(o.bbb.meetings.flatMap((m) => (m.recordKey ? [m.recordKey] : []))) : undefined;
    const known: { key: string; endedAt?: number }[] = [];
    for (const e of o.tags.recordings ?? []) {
      const r = parseRecordEntry(e);
      if (r && !known.some((x) => x.key === r.key)) known.push(r);
    }
    for (const k of [...(running ?? [])].sort()) if (!known.some((x) => x.key === k)) known.push({ key: k });
    let aged = false;
    const entries: string[] = [];
    const slow: string[] = [];
    for (const r of known) {
      if (o.handedOff?.includes(r.key)) continue;
      const endedAt = running?.has(r.key) ? undefined : r.endedAt ?? (running ? now : undefined);
      if (endedAt !== undefined && now - endedAt >= hold * MINUTE) {
        aged = true;
        continue;
      }
      if (endedAt !== undefined && now - endedAt >= HANDOFF_SLOW_MIN * MINUTE) slow.push(r.key);
      entries.push(recordEntry(r.key, endedAt));
    }
    return { entries, aged, slow };
  };
  const pendingOf = (o: Pick<SlotObservation, 'tags' | 'bbb' | 'handedOff'>): string[] => entriesOf(o).entries;
  const pendingKeys = (s: Slot) => pendingOf(s.o);
  /** The hand-off of the host's recordings is done, or recordingHoldMin since it became empty ran out. */
  const handedOff = (s: Slot) => pendingKeys(s).length === 0 || (s.o.tags.idleSince !== undefined && now - s.o.tags.idleSince >= hold! * MINUTE);
  const idle = (s: Slot) => empty(s) && s.o.tags.idleSince !== undefined && quietOver(s) && handedOff(s);
  /** Slots released this run with a record key still pending, or whose key's hold ran out (HandoffHoldExpired). */
  const expired = new Set<string>();
  const noteRelease = (s: Slot) => { if (pendingKeys(s).length > 0) expired.add(s.o.slot); };
  /** The recordings tag: the pending entries, oldest first, as many as fit TAG_VALUE_MAX. A pending entry that does
   *  not fit leaves the tag unanswered, and HandoffHoldExpired counts the host (landing S1-06f): its alarm mails it.
   *  shortcut: a host with more recordable meetings at once (28 running, or 17 ended and not handed off) keeps only the
   *  oldest after their end, the others only by the rest of its entries and quietMin; give the tag a second key when a
   *  stage needs more.
   *  A norecord/<id> marker counts as handed off; it is right only while BigBlueButton's chapter breaks are off
   *  (akka-apps recording.chapterBreakLengthInMinutes 0, the v4.0.2 default, which this project does not change): with
   *  breaks, archive checks only the last segment's marks, and a meeting recorded earlier could get <id>.norecord. */
  const trackRecordings = (s: Slot) => {
    if (hold === undefined) return;
    const { entries, aged } = entriesOf(s.o);
    if (aged) expired.add(s.o.slot);
    const kept: string[] = [];
    for (const e of entries) {
      if ([...kept, e].join(',').length > TAG_VALUE_MAX) break;
      kept.push(e);
    }
    if (kept.length < entries.length) expired.add(s.o.slot);
    if (JSON.stringify(kept) !== JSON.stringify(s.o.tags.recordings ?? [])) tag(s, { recordings: kept.length > 0 ? kept : null });
  };
  const goneNow = (s: Slot) => s.o.bbb === undefined && !s.o.anyTargetHealthy
    && !(s.o.server !== undefined && s.o.server.state !== 'disabled' && s.o.server.online)
    // An EC2 signal against it: a host this busy is overloaded (its API and health checks time out), not gone.
    && !(s.o.cpuPercent !== undefined && s.o.cpuPercent >= p.cpuTargetPercent);
  const gone = (s: Slot) => goneNow(s) && s.o.tags.offlineSince !== undefined
    && now - s.o.tags.offlineSince >= p.offlineBrokenMin * MINUTE && quietOver(s);
  const cooling = (s: Slot) => s.o.tags.brokenAt !== undefined && now - s.o.tags.brokenAt < p.brokenCooldownMin * MINUTE;
  /** Draining for longer than drainNotifyHours (drain-too-long mails it): it no longer holds other hosts back. */
  const stuck = (s: Slot) => s.o.tags.drainSince !== undefined && now - s.o.tags.drainSince >= p.drainNotifyHours * HOUR;

  const capacity = () => {
    const by = (...states: SlotState[]) => slots.filter((s) => states.includes(state(s)));
    const lost = (s: Slot) => known && s.o.server !== undefined && !s.o.server.online;
    const active = by('ACTIVE').filter((s) => !lost(s));
    const coming = by('STARTING', 'READY');
    // Free seats count against the overload of a host: Scalelite cannot move a meeting, but the seats taken
    // beyond seatsPerHost show that arrivals outran the hosts, and a host still starting gives only its own seatsPerHost.
    const freeSeats = known ? sum(active.map((s) => p.seatsPerHost - s.o.server!.load)) + p.seatsPerHost * coming.length : undefined;
    const videosOf = (s: Slot) => sum(s.o.bbb!.meetings.map((m) => m.videos));
    const withVideos = known ? active.filter((s) => s.o.bbb) : [];
    const videosPerHost = known ? average(withVideos.map(videosOf)) : undefined;
    const cpus = active.flatMap((s) => (s.o.cpuPercent === undefined ? [] : [s.o.cpuPercent]));
    // The second and third signal (videos, CPU) know nothing of coming hosts: they count only while none is coming. They
    // read the least loaded host, where Scalelite puts the next meeting: one busy host beside empty ones
    // starts nothing.
    const leastVideos = least(withVideos.map(videosOf));
    const leastCpu = least(cpus);
    const signal = coming.length === 0
      && ((leastVideos !== undefined && leastVideos > p.videosPerHostTarget) || (leastCpu !== undefined && leastCpu > p.cpuTargetPercent));
    const draining = by('CORDONED', 'TERMINATING');
    const seatsShort = freeSeats !== undefined && freeSeats < p.reserveSeats;
    return {
      active, coming, draining,
      serving: by('ACTIVE', 'STARTING', 'READY'),
      /** The draining hosts that hold back a scale-in and the generation change: all but the stuck ones. */
      holding: draining.filter((s) => !stuck(s)),
      retiring: by('RETIRING'),
      freeSeats, videosPerHost,
      short: seatsShort || signal,
      /** Hosts a start for load wants: as many as the missing seats need, one for a signal. */
      hostsShort: seatsShort ? Math.max(1, Math.ceil((p.reserveSeats - freeSeats!) / Math.max(1, p.seatsPerHost))) : signal ? 1 : 0,
      surplus: freeSeats !== undefined && freeSeats - p.seatsPerHost > p.reserveSeats && active.length - 1 >= minimum,
    };
  };
  const observed = capacity();

  const markBroken = (s: Slot, reason: BrokenReason) => {
    noteRelease(s);
    step(s, { kind: 'MarkBroken', slot: s.o.slot, reason });
    if (s.o.server && s.o.server.state !== 'disabled') step(s, { kind: 'Disable', slot: s.o.slot });
    if (s.o.desired === 1) step(s, { kind: 'SetDesired', slot: s.o.slot, desired: 0 });
    tag(s, { ...CLEAR_ALL, brokenAt: now });
  };
  const trackIdle = (s: Slot) => {
    if (!s.o.bbb) return;
    if (!empty(s)) tag(s, { idleSince: null });
    else if (s.o.tags.idleSince === undefined) tag(s, { idleSince: now });
  };
  const cordon = (s: Slot) => {
    step(s, { kind: 'Cordon', slot: s.o.slot });
    tag(s, { drainSince: s.o.tags.drainSince ?? now, idleSince: null }); // quiet time counts from the cordon
  };
  const notifyLongMeetings = (s: Slot) => {
    const bbb = s.o.bbb;
    if (!bbb) return;
    const before = s.o.tags.notified ?? [];
    const kept = before.filter((id) => bbb.meetings.some((m) => m.id === id));
    // At most NOTIFIED_MAX per host, oldest first, so that the tag keeps every reported meeting and none is mailed twice;
    // the others follow when a reported one ends.
    const fresh = bbb.meetings
      .filter((m) => now - m.startedAt >= p.drainNotifyHours * HOUR && !before.includes(m.id))
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1)) // ids are unique on a host
      .slice(0, Math.max(0, NOTIFIED_MAX - kept.length));
    for (const m of fresh) {
      step(s, { kind: 'Notify', slot: s.o.slot, topic: 'longMeeting', meetingId: m.id, hours: Math.floor((now - m.startedAt) / HOUR), participants: m.participants, meetings: bbb.meetings.length });
    }
    if (fresh.length > 0) tag(s, { notified: [...kept, ...fresh.map((m) => m.id)] });
  };
  let registrationSeconds: number | undefined;

  /** The steps that follow from a slot's own state; none of them starts a host or begins a scale-in. */
  const maintain = (s: Slot) => {
    trackRecordings(s);
    const st = state(s);
    const server = known ? s.o.server : undefined;
    if (known && ['ACTIVE', 'READY', 'CORDONED', 'TERMINATING'].includes(st)) {
      if (!goneNow(s)) tag(s, { offlineSince: null });
      else if (s.o.tags.offlineSince === undefined) tag(s, { offlineSince: now });
    }
    switch (st) {
      case 'OFF':
      case 'BROKEN':
        if (server && server.state !== 'disabled') step(s, { kind: 'Disable', slot: s.o.slot });
        return;
      case 'STARTING':
        if (s.o.tags.startedAt === undefined) tag(s, { startedAt: now });
        return;
      case 'READY':
        if (!known) return;
        if (!server) step(s, { kind: 'AddServer', slot: s.o.slot });
        if (s.o.server!.state !== 'enabled') {
          step(s, { kind: 'Enable', slot: s.o.slot });
          if (s.o.tags.startedAt !== undefined) registrationSeconds = Math.max(registrationSeconds ?? 0, Math.round((now - s.o.tags.startedAt) / 1000));
        }
        return;
      case 'CORDONED':
        if (s.o.tags.drainSince === undefined) tag(s, { drainSince: now });
        trackIdle(s);
        notifyLongMeetings(s);
        return;
      case 'RETIRING':
        if (server?.state === 'enabled') cordon(s);
        return;
      case 'TERMINATING': {
        // 9c: with desired 1, Auto Scaling would start a host of the old generation in its place. Desired 0 leaves the
        // instance where it is (the hook still holds it), so this holds with Scalelite unknown too.
        if (!s.active && s.o.desired === 1) step(s, { kind: 'SetDesired', slot: s.o.slot, desired: 0 });
        if (s.o.instance?.lifecycle !== 'Terminating:Wait') return;
        const instanceId = s.o.instance.id;
        if (server?.state === 'enabled') cordon(s);
        if (s.o.tags.drainSince === undefined) tag(s, { drainSince: now });
        trackIdle(s);
        // Not gone() here. Out of its target groups and offline in Scalelite, the host's own API is the only
        // signal left, and a probe that fails (bbb-web restarting, a throttle) looks like a dead host. Only EC2 saying
        // the instance stopped, or SILENT_RELEASE_HOURS of silence, counts as gone; until then it gets its heartbeats.
        const silentLong = s.o.tags.offlineSince !== undefined && now - s.o.tags.offlineSince >= SILENT_RELEASE_HOURS * HOUR;
        const dead = known && s.o.bbb === undefined && (s.o.ec2Stopped === true || silentLong);
        if (known && (idle(s) || dead)) {
          noteRelease(s);
          if (dead) step(s, { kind: 'MarkBroken', slot: s.o.slot, reason: 'offline' });
          if (server && s.o.server!.state !== 'disabled') step(s, { kind: 'Disable', slot: s.o.slot });
          step(s, { kind: 'CompleteHook', slot: s.o.slot, instanceId, result: 'CONTINUE' });
          // With desired capacity 1 (active generation only, 9c), Auto Scaling launches a new instance: STARTING, and the
          // next pass gives it its start time.
          tag(s, { ...CLEAR_ALL, ...(dead ? { brokenAt: now } : {}) });
          return;
        }
        if (s.o.tags.heartbeatAt === undefined || now - s.o.tags.heartbeatAt >= p.heartbeatIntervalMin * MINUTE) {
          step(s, { kind: 'HeartbeatHook', slot: s.o.slot, instanceId });
          tag(s, { heartbeatAt: now });
        }
        notifyLongMeetings(s);
        return;
      }
      case 'ACTIVE':
        return;
    }
  };
  /** maintain() until the slot settles; its rules settle in at most three passes, more is a bug. */
  const settle = () => {
    for (const s of slots) {
      for (let pass = 0; ; pass++) {
        const before = JSON.stringify(s.o) + s.steps.length;
        maintain(s);
        if (JSON.stringify(s.o) + s.steps.length === before) break;
        if (pass === 3) throw new Error(`slot ${s.o.slot} does not settle`);
      }
    }
  };

  // 0. Lifecycle actions that hold nobody, whatever Scalelite says.
  for (const s of slots) {
    if (s.o.instance?.lifecycle === 'Pending:Wait') step(s, { kind: 'ProceedHook', slot: s.o.slot, instanceId: s.o.instance.id, hook: 'launch' });
    for (const id of s.o.warmWaiting ?? []) step(s, { kind: 'ProceedHook', slot: s.o.slot, instanceId: id, hook: 'warm' });
  }
  // 1. Broken slots (state BROKEN), only with Scalelite known. For 'offline': one host at a time,
  // the one gone longest, and the next only offlineBrokenMin after the last mark of any slot (so a run on its own
  // result marks nothing more); none while two or more and more than half of the serving hosts look gone at once.
  // A fault they share (the internal ALB path, a security group, bbb-web restarting everywhere) would otherwise set
  // every host to 0 in one run; the log line, the probe-errors alarm and start-failed of the hosts that then cannot
  // start carry it to the operator.
  if (known) {
    const serving = slots.filter((s) => ['ACTIVE', 'READY', 'CORDONED'].includes(state(s)));
    const lookGone = serving.filter(goneNow);
    const shared = lookGone.length >= 2 && lookGone.length * 2 > serving.length;
    if (shared) note(`${lookGone.length} of ${serving.length} serving hosts look gone at once (${lookGone.map((s) => s.o.slot).join(', ')}): a shared fault, none is marked BROKEN`);
    const lastMark = Math.max(...slots.map((s) => s.o.tags.brokenAt ?? -Infinity));
    // READY is never gone (its target is healthy or its API answers); the sort is stable, so equal times keep slot order.
    const offline = shared || now - lastMark < p.offlineBrokenMin * MINUTE ? undefined
      : serving.filter(gone).sort((a, b) => a.o.tags.offlineSince! - b.o.tags.offlineSince!)[0];
    for (const s of slots) {
      const st = state(s);
      const startedAt = s.o.tags.startedAt;
      if (st === 'STARTING' && startedAt !== undefined && now - startedAt >= p.startTimeoutMin * MINUTE && s.o.bbb === undefined && quietOver(s)) markBroken(s, 'start-timeout');
      else if (s === offline) markBroken(s, 'offline');
    }
  }
  // 2. Each slot's own next step (READY -> enable, the termination hook, drain marks, notifications).
  settle();

  // 3. Scale-out: back what is cordoned first, then start.
  const beforeScaleOut = capacity();
  const forMinimum = Math.max(0, minimum - beforeScaleOut.serving.length);
  // A start for load, seen in two runs in a row: as many hosts as the missing seats need, in one run.
  const forSeats = beforeScaleOut.short && marks.shortSince !== undefined && marks.shortSince < now ? beforeScaleOut.hostsShort : 0;
  // Only a start for seats beyond the minimum takes a warm slot first (step 5).
  const forLoad = forSeats > forMinimum;
  let wanted = Math.max(forMinimum, forSeats);
  let rejoined = 0;
  const rejoin = (ofCurrent: boolean, n: number) => {
    const rejoinable = slots.filter((s) => state(s) === 'CORDONED' && current(s) === ofCurrent && s.o.targetHealthy)
      .sort((a, b) => participantsOf(b) - participantsOf(a) || a.index - b.index);
    for (const s of rejoinable.slice(0, n)) {
      if (!s.o.server) step(s, { kind: 'AddServer', slot: s.o.slot });
      step(s, { kind: 'Enable', slot: s.o.slot });
      tag(s, { drainSince: null, idleSince: null, notified: null });
      rejoined++;
    }
  };
  if (known) {
    rejoin(true, wanted);
    // 9d: more hosts wanted than step 5 can start in the active generation (no slot OFF, or maxHosts reached): a
    // cordoned host of another generation comes back. It runs anyway and has room; 9b cordons it again once that
    // leaves enough seats. 10c: the same for an aged host inside a maintenance window.
    const startable = Math.max(0, Math.min(slots.filter(canStart).length, p.maxHosts - slots.filter((s) => s.o.desired === 1).length));
    if (wanted - rejoined > startable) rejoin(false, wanted - rejoined - startable);
  }
  wanted -= rejoined;

  // 4. Release one drained host, if no other is on its way out.
  let retired = false;
  if (known && capacity().retiring.length === 0) {
    const s = slots.find((x) => state(x) === 'CORDONED' && idle(x));
    if (s) {
      if (s.o.server && s.o.server.state !== 'disabled') step(s, { kind: 'Disable', slot: s.o.slot });
      step(s, { kind: 'SetDesired', slot: s.o.slot, desired: 0 });
      noteRelease(s);
      tag(s, { startedAt: null, drainSince: null, heartbeatAt: null, notified: null, recordings: null });
      retired = true;
    }
  }

  // 5. Start hosts of the active generation: other zone than a broken slot first. A start for load takes a slot with a
  // ready warm-pool instance next. Then the emptier zone, then a slot without a warm pool: a start that
  // fills the minimum (or replaces a host of another generation, 9a) leaves the warm slot off, so that its stopped
  // instance stays for the next rise. A slot holds one host, so its pool is empty while it runs (a proof run: g1-1 started for
  // minHosts 1, its pool stood at 0, and the next start would have gone to g1-2 without one).
  let on = slots.filter((s) => s.o.desired === 1).length;
  const brokenZones = new Set(slots.filter(cooling).map((s) => s.o.az));
  const zoneHosts = (az: string) => slots.filter((s) => s.o.az === az && s.o.desired === 1).length;
  const pooled = (s: Slot) => s.o.warmSlot === true;
  let started = 0;
  const start = (limit: number, load: boolean) => {
    const next = slots.filter(canStart)
      .sort((a, b) => Number(brokenZones.has(a.o.az)) - Number(brokenZones.has(b.o.az))
        || (load ? Number(b.o.warm) - Number(a.o.warm) : 0)
        || zoneHosts(a.o.az) - zoneHosts(b.o.az)
        || Number(pooled(a)) - Number(pooled(b))
        || a.index - b.index)[0];
    if (!next || on >= limit) return false;
    step(next, { kind: 'SetDesired', slot: next.o.slot, desired: 1 });
    tag(next, { ...CLEAR_ALL, startedAt: now });
    on++;
    started++;
    return true;
  };
  while (wanted > 0 && start(p.maxHosts, forLoad)) wanted--;
  // 9a: replacement start. A host of another generation serves, every serving host is ACTIVE and online (nothing
  // comes, none is lost), nothing drains (but a stuck host) or leaves: one host of the active generation starts, also
  // beyond maxHosts (at most maxHosts + 1), so that 9b can cordon an old one.
  const beforeReplace = capacity();
  const settled = known && beforeReplace.serving.length === beforeReplace.active.length && beforeReplace.holding.length === 0 && beforeReplace.retiring.length === 0;
  if (settled && beforeReplace.serving.some((s) => !s.active)) start(p.maxHosts + 1, false);
  // 10a: replacement start for an aged host, only when cordoning it now would leave too few seats (no surplus) and
  // seats are not short (step 3 starts for load then). Up to maxHosts: the replacement takes a free slot of the same
  // generation.
  else if (settled && beforeReplace.active.some(aged) && !beforeReplace.surplus && !beforeReplace.short) start(p.maxHosts, false);

  // 6. Scale-in: cordon one host, old generation first (and inside a maintenance window an aged host, 10b), then fewest
  // participants, then a warm slot (its pool fills again once it stops), then oldest.
  // 9b: a replacement cordon needs no scaleInHoldMin. Its replacement came first: a host of the active generation
  // (not aged) is ACTIVE beside an old or aged one. Like any scale-in, only with surplus (one host less still leaves more
  // than reserveSeats), so that 9d does not take the old host back at the next rise.
  const beforeScaleIn = capacity();
  let cordoned = false;
  const replacing = beforeScaleIn.active.some(current) && beforeScaleIn.active.some((s) => !current(s) && s.o.bbb !== undefined);
  if (known && rejoined + started === 0 && !retired && beforeScaleIn.surplus && !beforeScaleIn.short
    && beforeScaleIn.holding.length === 0 && beforeScaleIn.retiring.length === 0 && beforeScaleIn.coming.length === 0
    && (replacing || (marks.surplusSince !== undefined && now - marks.surplusSince >= p.scaleInHoldMin * MINUTE))) {
    const candidate = beforeScaleIn.active
      .filter((s) => s.o.bbb !== undefined)
      .sort((a, b) => Number(current(a)) - Number(current(b))
        || participantsOf(a) - participantsOf(b)
        || Number(pooled(b)) - Number(pooled(a))
        || a.generation - b.generation
        || (a.o.tags.startedAt ?? 0) - (b.o.tags.startedAt ?? 0)
        || a.index - b.index)[0];
    if (candidate) {
      cordon(candidate);
      cordoned = true;
      // 10e: an aged host's meetings hear why their host closes: maintenance.chatMessage into each one's public chat,
      // once (no new meeting comes to a cordoned host), oldest first. A meeting without a meetingID gets none.
      if (aged(candidate) && maintenance!.chatMessage !== undefined) {
        const meetings = [...candidate.o.bbb!.meetings].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
        for (const m of meetings.filter((x) => x.meetingId !== undefined).slice(0, CHAT_MAX)) step(candidate, { kind: 'Chat', slot: candidate.o.slot, meetingId: m.meetingId! });
      }
    }
  }
  // 7. Follow-up steps of what this run changed (the drain marks and notifications of a cordoned host).
  settle();

  // 8. Hysteresis marks of the state this run leaves behind; any scaling restarts both waits.
  const after = capacity();
  const changed = rejoined + started > 0 || retired || cordoned;
  const shortSince = after.short ? (!changed && beforeScaleOut.short && marks.shortSince !== undefined ? marks.shortSince : now) : undefined;
  const surplusSince = after.surplus ? (!changed && beforeScaleIn.surplus && marks.surplusSince !== undefined ? marks.surplusSince : now) : undefined;

  const actions: Action[] = [];
  for (const s of slots) {
    const update: TagUpdate = {};
    for (const key of TAG_KEYS) {
      const [was, is] = [s.original[key], s.o.tags[key]];
      if (JSON.stringify(was) !== JSON.stringify(is)) (update as Record<string, unknown>)[key] = is ?? null;
    }
    // The notified tag goes before the mails. When it cannot be written, act() skips the slot's mails, and the
    // next run sends them; a mail that fails after it is not repeated (at most once, never one a minute).
    // The chat messages (10e) go last, after the tags: one that fails skips only the ones after it.
    const own = s.steps.filter((a) => a.kind !== 'Chat');
    const chats = s.steps.filter((a) => a.kind === 'Chat');
    const mails = own.findIndex((a) => a.kind === 'Notify');
    if (mails >= 0 && 'notified' in update) {
      actions.push(...own.slice(0, mails), { kind: 'Tag', slot: s.o.slot, tags: { notified: update.notified } }, ...own.slice(mails));
      delete update.notified;
    } else actions.push(...own);
    if (Object.keys(update).length > 0) actions.push({ kind: 'Tag', slot: s.o.slot, tags: update });
    actions.push(...chats);
  }
  if (shortSince !== marks.shortSince || surplusSince !== marks.surplusSince) {
    actions.push({ kind: 'SetMarks', marks: { shortSince: shortSince ?? null, surplusSince: surplusSince ?? null } });
  }

  // 9. Metrics of what this run observed.
  const handoffUnknown = observation.slots.some((o) => o.handedOff === undefined && pendingOf(o).length > 0);
  const slowKeys = handoffUnknown ? [] : observation.slots.flatMap((o) => entriesOf(o).slow.map((k) => `${o.slot} ${k}`));
  const drainHours = observed.draining.flatMap((s) => (s.original.drainSince === undefined ? [] : [(now - s.original.drainSince) / HOUR]));
  const others = observation.slots.filter((o) => slotNumbers(o.slot).generation !== activeGeneration);
  const metrics: Metrics = {
    ScalerHeartbeat: 1,
    ActiveHosts: observed.active.length,
    CordonedHosts: observed.draining.length,
    StartingHosts: observed.coming.length,
    ProcessingRecordings: sum(observation.slots.map((o) => o.bbb?.processingRecordings ?? 0)),
    ...(known ? { TotalLoad: sum(observation.slots.map((o) => (o.server && o.server.state !== 'disabled' ? o.server.load : 0))) } : {}),
    ...(observed.freeSeats !== undefined ? { FreeSeats: observed.freeSeats } : {}),
    ...(observed.videosPerHost !== undefined ? { VideosPerHost: observed.videosPerHost } : {}),
    ...(drainHours.length > 0 ? { DrainHours: Math.max(...drainHours) } : {}),
    ...(registrationSeconds !== undefined ? { RegistrationSeconds: registrationSeconds } : {}),
    // 9e: only while slots of another generation exist, so that its alarm (3 minutes of 0) means "that generation is empty".
    ...(others.length > 0 ? { RetiringHosts: others.filter((o) => o.desired === 1 || o.instance !== undefined).length } : {}),
    // 9f: slots marked BROKEN within brokenCooldownMin, this run's marks included (alarm start-failed).
    BrokenSlots: slots.filter(cooling).length,
    // recording.offHost only: the pending record keys of what this run observed and those of them pending
    // HANDOFF_SLOW_MIN after their meeting's end (both left out while the hand-off was unknown for a slot with keys),
    // and the hosts this run released before their keys were handed off.
    ...(hold === undefined ? {} : {
      ...(handoffUnknown ? {} : { PendingHandoffs: sum(observation.slots.map((o) => pendingOf(o).length)), HandoffSlow: slowKeys.length }),
      HandoffHoldExpired: expired.size,
    }),
    // 10d: with maintenance only, over the serving hosts this run observed whose first start EC2 reported.
    ...(maintenance ? maintenanceMetrics(maintenance, observed.serving.flatMap((s) => (s.o.launchedAt === undefined ? [] : [{ active: s.active, hours: (now - s.o.launchedAt) / HOUR }]))) : {}),
  };
  actions.push({ kind: 'PutMetrics', metrics });
  // Each run that counts a host names its slot (landing S1-06g): a tag that stays full has no other step to log it.
  if (expired.size > 0) note(`HandoffHoldExpired: ${[...expired].sort().join(', ')} (a record key left the tag, or its host went, before its hand-off)`);
  // Landing S1-06j: the slot and record key of each key counted in HandoffSlow, in each run that counts one.
  if (slowKeys.length > 0) note(`HandoffSlow: ${slowKeys.join(', ')} (ended ${HANDOFF_SLOW_MIN} minutes ago or more, not in the hand-off)`);
  return actions;
}

/** HostAgeHours of the oldest host, OverdueHosts of the active generation (rule 10d, alarm host-too-old). */
function maintenanceMetrics(m: MaintenanceConfig, hosts: readonly { active: boolean; hours: number }[]): Pick<Metrics, 'HostAgeHours' | 'OverdueHosts'> {
  const overdue = m.hostMaxAgeHours + maintenanceGapHours(m.windows) + 24;
  return {
    ...(hosts.length > 0 ? { HostAgeHours: Math.max(...hosts.map((h) => h.hours)) } : {}),
    OverdueHosts: hosts.filter((h) => h.active && h.hours >= overdue).length,
  };
}
