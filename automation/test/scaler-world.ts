// Test helpers for decide(): the example parameters, slot builders, a model of what each step does to the world
// (apply), and a seeded generator of random observations. No AWS client, no I/O beyond reading config/example.json.
import fs from 'node:fs';
import path from 'node:path';
import type { Action, MeetingObservation, Observation, ScalerParams, SlotObservation, SlotTags } from '../src/scaler-types.ts';
import { DAYS, scalerParams } from '../src/scaler-types.ts';

const example = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'config', 'example.json'), 'utf8'));

/** Thursday 2026-11-12 11:00 in Europe/Berlin. */
export const T0 = Date.UTC(2026, 10, 12, 10, 0, 0);
export const MIN = 60_000;
export const HOUR = 60 * MIN;

/**
 * The example config's scaler parameters, without schedule windows unless a test sets them, and with seatsPerHost
 * pinned to 120 for every test that calls params(). The rule cases and simulations are written for 120 seats: without
 * the pin, with the example's 100 (landing S1-01d), 9 cases of decide.test.ts fail (3c, 4e, 9b twice, 9d, 13g, 13k,
 * 13l, metrics of the run) and so does scaler/scaler-sim.test.ts "generation change at flat load" (seed 51: about 250
 * participants on 4 hosts of 100 never make a surplus, so the g1 hosts stay on). Their participant counts and expected
 * free seats are rule fixtures, not measurements, so they stay at 120 rather than follow the example. The burst
 * scenarios of scaler-sim.test.ts run with 120 too. The example's own 100 decides a start in scaler-config.test.ts.
 */
export const params = (over: Partial<ScalerParams> = {}): ScalerParams => ({
  ...scalerParams(example.bbb, example.scaler),
  seatsPerHost: 120,
  minHostsSchedule: { timeZone: 'Europe/Berlin', windows: [] },
  ...over,
});

export const meeting = (id: string, participants: number, over: Partial<MeetingObservation> = {}): MeetingObservation =>
  ({ id, participants, videos: 0, startedAt: T0 - HOUR, ...over });

type SlotOver = Partial<Omit<SlotObservation, 'slot' | 'az'>>;
const AZ: Record<string, string> = { a: 'eu-central-1a', b: 'eu-central-1b' };
// One target group healthy is as good as every one for gone() unless a row says otherwise (anyTargetHealthy).
const base = (slot: string, az: 'a' | 'b', over: SlotOver): SlotObservation => {
  const s = { slot, az: AZ[az], desired: 0 as const, warm: false, targetHealthy: false, tags: {}, ...over };
  return { ...s, anyTargetHealthy: over.anyTargetHealthy ?? s.targetHealthy };
};

export const off = (slot: string, az: 'a' | 'b', over: SlotOver = {}) => base(slot, az, over);
export const starting = (slot: string, az: 'a' | 'b', startedAt: number, over: SlotOver = {}) =>
  base(slot, az, { desired: 1, instance: { id: `i-${slot}`, lifecycle: 'InService' }, tags: { startedAt }, ...over });
/** A host taking meetings: enabled and online in Scalelite, load = participants unless given. */
export const active = (slot: string, az: 'a' | 'b', meetings: MeetingObservation[] = [], over: SlotOver & { load?: number } = {}) => {
  const { load, ...rest } = over;
  return base(slot, az, {
    desired: 1, instance: { id: `i-${slot}`, lifecycle: 'InService' }, targetHealthy: true,
    server: { state: 'enabled', online: true, load: load ?? meetings.reduce((n, m) => n + m.participants, 0) },
    bbb: { meetings, processingRecordings: 0 }, tags: { startedAt: T0 - 5 * HOUR }, ...rest,
  });
};
/** A host being drained: cordoned in Scalelite since drainSince. */
export const cordoned = (slot: string, az: 'a' | 'b', meetings: MeetingObservation[], tags: SlotTags, over: SlotOver = {}) =>
  active(slot, az, meetings, { server: { state: 'cordoned', online: true, load: meetings.reduce((n, m) => n + m.participants, 0) }, tags: { startedAt: T0 - 5 * HOUR, ...tags }, ...over });

export const observe = (slots: SlotObservation[], over: Partial<Observation> = {}): Observation => ({ scaleliteReachable: true, slots, marks: {}, ...over });

/** The steps without the metrics (every run writes them). */
export const steps = (actions: Action[]) => actions.filter((a) => a.kind !== 'PutMetrics');
export const metrics = (actions: Action[]) => (actions.find((a) => a.kind === 'PutMetrics') as Extract<Action, { kind: 'PutMetrics' }>).metrics;

/** What the steps do to the world, as observe would read it right after them (Scalelite has not polled yet). */
export function apply(o: Observation, actions: Action[]): Observation {
  const slots = new Map(o.slots.map((s) => [s.slot, structuredClone(s) as any]));
  let marks = { ...o.marks };
  for (const a of actions) {
    if (a.kind === 'PutMetrics' || a.kind === 'MarkBroken' || a.kind === 'Notify' || a.kind === 'HeartbeatHook') continue;
    if (a.kind === 'SetMarks') {
      marks = {};
      if (a.marks.shortSince !== null) marks.shortSince = a.marks.shortSince;
      if (a.marks.surplusSince !== null) marks.surplusSince = a.marks.surplusSince;
      continue;
    }
    const s = slots.get(a.slot);
    if (!s) throw new Error(`step for an unknown slot ${a.slot}`);
    switch (a.kind) {
      case 'SetDesired': s.desired = a.desired; break;
      case 'AddServer':
        if (s.server) throw new Error(`AddServer on registered ${a.slot}`);
        s.server = { state: 'disabled', online: false, load: 0 };
        break;
      case 'Enable': case 'Cordon': case 'Disable':
        if (!s.server) throw new Error(`${a.kind} on unregistered ${a.slot}`);
        s.server.state = { Enable: 'enabled', Cordon: 'cordoned', Disable: 'disabled' }[a.kind];
        break;
      case 'CompleteHook':
        if (s.instance?.lifecycle !== 'Terminating:Wait' || s.instance.id !== a.instanceId) throw new Error(`CompleteHook without a waiting instance on ${a.slot}`);
        delete s.instance;
        // Landing F16: its targets go with it (decide.ts step()), also where the generator left them healthy.
        Object.assign(s, { targetHealthy: false, anyTargetHealthy: false });
        break;
      case 'ProceedHook':
        if (a.hook === 'launch') {
          if (s.instance?.lifecycle !== 'Pending:Wait' || s.instance.id !== a.instanceId) throw new Error(`ProceedHook launch without an instance in Pending:Wait on ${a.slot}`);
          s.instance.lifecycle = 'Pending';
        } else {
          if (!s.warmWaiting?.includes(a.instanceId)) throw new Error(`ProceedHook warm for ${a.instanceId}, not waiting in the warm pool of ${a.slot}`);
          s.warmWaiting = s.warmWaiting.filter((id: string) => id !== a.instanceId);
        }
        break;
      case 'Tag':
        for (const [k, v] of Object.entries(a.tags)) { if (v === null) delete s.tags[k]; else s.tags[k] = v; }
        break;
    }
  }
  return { ...o, slots: [...slots.values()], marks };
}

/** mulberry32: a small seeded generator, so that every random state can be reproduced from its seed. */
export function seeded(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}

/** A random observation, deliberately also contradictory (stale tags, odd Scalelite states), with parameters and a time. */
export function randomCase(seed: number): { observation: Observation; p: ScalerParams; now: number } {
  const r = seeded(seed);
  const now = T0 + r.int(0, 7 * 24) * HOUR + r.int(0, 59) * MIN;
  const maxHosts = r.int(1, 4);
  const generations = r.chance(0.3) ? [1, 2] : [1];
  const p = params({
    generation: `g${r.pick(generations)}`,
    maxHosts,
    minHosts: r.int(1, maxHosts),
    seatsPerHost: r.pick([60, 120]),
    reserveSeats: r.pick([0, 30, 60]),
    videosPerHostTarget: r.pick([5, 60]),
    quietMin: r.pick([1, 10]),
    minHostsSchedule: {
      timeZone: r.pick(['Europe/Berlin', 'UTC']),
      windows: r.chance(0.4) ? [{ days: DAYS.filter(() => r.chance(0.6)), fromHour: r.int(0, 12), toHour: r.int(13, 24), minHosts: r.int(1, maxHosts + 1) }] : [],
    },
  });
  const ago = () => now - r.pick([0, 1, 2, 3, 9, 10, 15, 19, 20, 25, 40, 600, 800]) * MIN;
  // The later fields (anyTargetHealthy, ec2Stopped, long silences) draw from a stream of their own, so that the
  // states of every earlier seed stay as they were.
  const x = seeded(seed ^ 0x5bd1e995);
  const maybe = <T>(p: number, f: () => T) => (r.chance(p) ? f() : undefined);
  const slots: SlotObservation[] = [];
  for (const g of generations) {
    for (let k = 1; k <= maxHosts; k++) {
      const meetings = Array.from({ length: r.pick([0, 0, 1, 2]) }, (_, i) => meeting(`m-${g}-${k}-${i}`, r.int(0, 80), { videos: r.int(0, 30), startedAt: now - r.pick([1, 30, 700, 719, 720, 900]) * MIN }));
      const tags: Record<string, unknown> = {};
      for (const key of ['startedAt', 'drainSince', 'idleSince', 'offlineSince', 'heartbeatAt', 'brokenAt'] as const) if (r.chance(0.35)) tags[key] = ago();
      if (meetings.length > 0 && r.chance(0.3)) tags.notified = [meetings[0].id, ...(r.chance(0.3) ? ['m-gone'] : [])];
      const desired = r.chance(0.6) ? 1 : 0;
      const lifecycle = r.pick(['Pending', 'Pending:Wait', 'InService', 'InService', 'Terminating:Wait', 'Terminating'] as const);
      const slot: SlotObservation = {
        slot: `g${g}-${k}`,
        az: r.pick(['eu-central-1a', 'eu-central-1b']),
        desired,
        ...(r.chance(desired ? 0.85 : 0.3) ? { instance: { id: `i-g${g}-${k}`, lifecycle } } : {}),
        warm: r.chance(0.3),
        ...(r.chance(0.15) ? { warmWaiting: [`i-w-g${g}-${k}`] } : {}),
        targetHealthy: r.chance(0.6),
        anyTargetHealthy: false,
        ...(r.chance(0.7) ? { server: { state: r.pick(['enabled', 'enabled', 'cordoned', 'disabled'] as const), online: r.chance(0.8), load: r.int(0, 150) } } : {}),
        ...(r.chance(0.75) ? { bbb: { meetings, processingRecordings: r.pick([0, 0, 0, 1]) } } : {}),
        ...(r.chance(0.5) ? { cpuPercent: r.int(5, 95) } : {}),
        tags: tags as SlotTags,
      };
      if (slot.instance?.lifecycle === 'Terminating:Wait' && x.chance(0.2)) tags.offlineSince = now - x.pick([300, 359, 360, 400]) * MIN;
      slots.push({
        ...slot,
        anyTargetHealthy: slot.targetHealthy || x.chance(0.3),
        ...(slot.instance?.lifecycle === 'Terminating:Wait' && x.chance(0.25) ? { ec2Stopped: true as const } : {}),
      });
    }
  }
  const marks = { ...(r.chance(0.4) ? { shortSince: maybe(1, ago) } : {}), ...(r.chance(0.4) ? { surplusSince: maybe(1, ago) } : {}) };
  return { observation: { scaleliteReachable: r.chance(0.85), slots, marks }, p, now };
}

/**
 * A random state in the middle of a generation change: two generations, the old one mostly serving or
 * draining, the active one (g2, or g1 on the way back) mostly off, starting or serving, with consistent slots. randomCase
 * reaches these states too rarely; the decide() properties run over both.
 */
export function changeCase(seed: number): { observation: Observation; p: ScalerParams; now: number } {
  const r = seeded(seed);
  const maxHosts = r.int(1, 4);
  const [older, newer] = r.chance(0.7) ? [1, 2] : [2, 1];
  const p = params({
    generation: `g${newer}`, maxHosts, minHosts: r.int(1, maxHosts), reserveSeats: r.pick([0, 30, 60]), quietMin: r.pick([1, 10]),
  });
  const meetings = (slot: string) => Array.from({ length: r.pick([0, 1, 2]) }, (_, i) => meeting(`m-${slot}-${i}`, r.int(0, 70)));
  const kinds = { [older]: ['active', 'active', 'active', 'cordoned', 'terminating', 'retiring', 'lost', 'off'], [newer]: ['off', 'off', 'warm', 'broken', 'starting', 'ready', 'active', 'active', 'cordoned'] };
  const slots: SlotObservation[] = [];
  for (const g of [1, 2]) {
    for (let k = 1; k <= maxHosts; k++) {
      const slot = `g${g}-${k}`;
      const az = k % 2 === 1 ? 'a' : 'b';
      const ms = meetings(slot);
      const kind = r.pick(kinds[g]);
      slots.push({
        off: () => off(slot, az),
        warm: () => off(slot, az, { warm: true }),
        broken: () => off(slot, az, { tags: { brokenAt: T0 - r.pick([5, 29, 30, 40]) * MIN } }),
        starting: () => starting(slot, az, T0 - r.pick([1, 5, 19, 20]) * MIN),
        ready: () => starting(slot, az, T0 - 6 * MIN, { targetHealthy: true }),
        active: () => active(slot, az, ms, { tags: { startedAt: T0 - r.pick([1, 60, 300]) * MIN } }),
        cordoned: () => cordoned(slot, az, ms, { drainSince: T0 - r.pick([5, 60]) * MIN, ...(ms.length === 0 && r.chance(0.5) ? { idleSince: T0 - r.pick([5, 10]) * MIN } : {}) }),
        terminating: () => active(slot, az, ms, { desired: r.pick([0, 1] as const), instance: { id: `i-${slot}`, lifecycle: r.pick(['Terminating:Wait', 'Terminating'] as const) }, targetHealthy: false }),
        retiring: () => active(slot, az, [], { desired: 0, server: { state: 'disabled', online: true, load: 0 } }),
        lost: () => active(slot, az, [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false, tags: { startedAt: T0 - 5 * HOUR, offlineSince: T0 - r.pick([1, 3]) * MIN } }),
      }[kind]!());
    }
  }
  const marks = { ...(r.chance(0.4) ? { shortSince: T0 - r.pick([0, 1]) * MIN } : {}), ...(r.chance(0.3) ? { surplusSince: T0 - r.pick([1, 20]) * MIN } : {}) };
  return { observation: observe(slots, { scaleliteReachable: r.chance(0.9), marks }), p, now: T0 };
}

/**
 * A random state of one generation with a maintenance block: hosts young and old by their first start, some cordoned,
 * at a random hour of the week, inside a window or not. The decide() properties run over these too (rule 10).
 */
export function maintenanceCase(seed: number): { observation: Observation; p: ScalerParams; now: number } {
  const r = seeded(seed);
  const maxHosts = r.int(1, 4);
  // Most states at night inside the nightly window (Berlin, 02:xx to 04:xx), the others at a random hour of the week.
  const night = r.chance(0.6);
  const now = night ? T0 + 16 * HOUR + r.int(0, 6) * 24 * HOUR + r.int(-60, 119) * MIN : T0 + r.int(0, 7 * 24 - 1) * HOUR + r.int(0, 59) * MIN;
  const hostMaxAgeHours = r.pick([1, 24, 168]);
  const windows = night || r.chance(0.5) ? [{ days: [...DAYS], fromHour: 2, toHour: 5 }] : [{ days: [...DAYS.filter(() => r.chance(0.5)), 'thu' as const], fromHour: r.int(0, 11), toHour: r.int(12, 24) }];
  const p = params({
    maxHosts, minHosts: r.pick([1, 1, r.int(1, maxHosts)]), seatsPerHost: r.pick([60, 120]), reserveSeats: r.pick([0, 30, 60]), quietMin: r.pick([1, 10]),
    maintenance: { timeZone: night ? 'Europe/Berlin' : r.pick(['Europe/Berlin', 'UTC']), windows: windows.map((w) => ({ ...w, days: [...new Set(w.days)] })), hostMaxAgeHours, chatMessage: 'Maintenance notice' },
  });
  const age = () => now - r.pick([0.5, 0.9, 1, 23, 25, 167, 168, 400]) * HOUR;
  const meetings = (slot: string) => Array.from({ length: r.pick([0, 0, 1, 2]) }, (_, i) => meeting(`m-${slot}-${i}`, r.int(0, 70), { startedAt: now - r.pick([5, 60, 900]) * MIN, meetingId: `room-${slot}-${i}` }));
  const slots: SlotObservation[] = [];
  for (let k = 1; k <= maxHosts; k++) {
    const slot = `g1-${k}`;
    const az = k % 2 === 1 ? 'a' : 'b';
    const ms = meetings(slot);
    const kind = r.pick(['off', 'warm', 'starting', 'active', 'active', 'active', 'cordoned', 'lost']);
    slots.push({
      off: () => off(slot, az),
      warm: () => off(slot, az, { warm: true, warmSlot: true }),
      starting: () => starting(slot, az, now - r.pick([1, 5]) * MIN, { launchedAt: now - 2 * MIN }),
      active: () => active(slot, az, ms, { launchedAt: age(), ...(r.chance(0.1) ? { server: { state: 'enabled', online: false, load: 0 } } : {}) }),
      cordoned: () => cordoned(slot, az, ms, { drainSince: now - r.pick([5, 60]) * MIN, ...(ms.length === 0 && r.chance(0.5) ? { idleSince: now - r.pick([5, 10]) * MIN } : {}) }, { launchedAt: age() }),
      lost: () => active(slot, az, [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false, launchedAt: age(), tags: { startedAt: now - 5 * HOUR, offlineSince: now - r.pick([1, 3]) * MIN } }),
    }[kind]!());
  }
  const marks = { ...(r.chance(0.4) ? { shortSince: now - r.pick([0, 1]) * MIN } : {}), ...(r.chance(0.4) ? { surplusSince: now - r.pick([1, 20]) * MIN } : {}) };
  return { observation: observe(slots, { scaleliteReachable: r.chance(0.9), marks }), p, now };
}
