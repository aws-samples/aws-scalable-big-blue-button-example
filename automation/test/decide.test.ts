// The decision table of the scaler: its 11 mandatory cases and the failure cases (rows named 4.5).
// Each row is an observation and the steps decide() must return (PutMetrics aside), at T0 = Thursday 11:00 Berlin.
// Section 12: the warm pool and the CPU signal.
// Section 9: the generation change, rules 9a to 9d, and the metrics of 9e and 9f.
// Section 14: maintenance windows, rule 10 (a host replaced by its age) and its metrics.
// owner-order: 2026-11-10 (scaler rules for a generation change)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, decide, inMaintenanceWindow, maintenanceGapHours, minimumHosts } from '../src/decide.ts';
import type { Action, MaintenanceConfig, Observation, ScalerParams } from '../src/scaler-types.ts';
import { DAYS } from '../src/scaler-types.ts';
import { active, apply, cordoned, HOUR, meeting, metrics, MIN, observe, off, params, starting, steps, T0 } from './scaler-world.ts';

interface Row { name: string; o: Observation; p?: Partial<ScalerParams>; now?: number; want: Action[] }

const busy = [meeting('m1', 5)];
const full = (slot: string, az: 'a' | 'b') => active(slot, az, [meeting(`m-${slot}`, 120)]);
const terminating = (over: Parameters<typeof active>[3] = {}) =>
  active('g1-1', 'a', [meeting('m1', 5)], { instance: { id: 'i-g1-1', lifecycle: 'Terminating:Wait' }, targetHealthy: false, ...over });
const clearMarks: Action = { kind: 'SetMarks', marks: { shortSince: null, surplusSince: null } };
const office = { timeZone: 'Europe/Berlin', windows: [{ days: ['thu' as const], fromHour: 8, toHour: 18, minHosts: 3 }] };
/** A serving host that looks gone since offlineSince: API silent, every target unhealthy, Scalelite has it offline. */
const lost = (slot: string, az: 'a' | 'b', offlineSince = T0 - 3 * MIN, over: Parameters<typeof active>[3] = {}) =>
  active(slot, az, [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false, tags: { startedAt: T0 - 5 * HOUR, offlineSince }, ...over });
/** A cordoned host with no meeting and a recording that stays in processing, draining for `hours`. */
const stuckOn = (slot: string, az: 'a' | 'b', hours: number) => cordoned(slot, az, [], { drainSince: T0 - hours * HOUR }, { bbb: { meetings: [], processingRecordings: 1 } });
// Section 14, owner-order: 2026-11-18 (O-9, O-10: maintenance windows, hosts replaced by age).
const nightly: MaintenanceConfig = { timeZone: 'Europe/Berlin', windows: [{ days: [...DAYS], fromHour: 2, toHour: 5 }], hostMaxAgeHours: 168 };
/** Friday 03:00 Berlin, inside the nightly window. */
const NIGHT = T0 + 16 * HOUR;
const nightMeeting = (id: string, participants: number, meetingId?: string, minutes = 30) => meeting(id, participants, { startedAt: NIGHT - minutes * MIN, ...(meetingId ? { meetingId } : {}) });
/** A serving host whose instance first started `hours` before NIGHT (default: above hostMaxAgeHours). */
const aged = (slot: string, az: 'a' | 'b', meetings = [] as ReturnType<typeof meeting>[], hours = 200) => active(slot, az, meetings, { launchedAt: NIGHT - hours * HOUR });
const young = (slot: string, az: 'a' | 'b', meetings = [] as ReturnType<typeof meeting>[]) => aged(slot, az, meetings, 1);

const rows: Row[] = [
  // 1. Never desired 0 for a host with a meeting or a recording in processing (and not inside quietMin).
  { name: '1a cordoned host with a meeting stays, a stale idle mark goes',
    o: observe([cordoned('g1-1', 'a', busy, { drainSince: T0 - 2 * HOUR, idleSince: T0 - 30 * MIN }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { idleSince: null } }] },
  { name: '1b cordoned host with a recording in processing stays',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - 30 * MIN }, { bbb: { meetings: [], processingRecordings: 1 } }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { idleSince: null } }] },
  { name: '1c cordoned idle host inside quietMin (9 of 10 minutes) stays',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - 9 * MIN }), active('g1-2', 'b')]),
    want: [] },
  { name: '1d cordoned idle host after quietMin is released: disable, then desired 0',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - 10 * MIN }), active('g1-2', 'b')]),
    want: [{ kind: 'Disable', slot: 'g1-1' }, { kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null } }] },
  { name: '1e cordoned host whose API does not answer is not taken as empty',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - 60 * MIN }, { bbb: undefined }), active('g1-2', 'b')]),
    want: [] },
  { name: '1f first idle run of a cordoned host only marks it',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { idleSince: T0 } }] },
  { name: '1g a host cordoned by hand is drained like any other: its drain starts now',
    o: observe([cordoned('g1-1', 'a', busy, {}), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0 } }] },

  // 2. Never below the schedule minimum, never above maxHosts.
  { name: '2a a schedule window raises the minimum to 3: two starts in one run, the emptier zone first',
    p: { minHostsSchedule: office },
    o: observe([active('g1-1', 'a'), off('g1-2', 'a'), off('g1-3', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } },
      { kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }] },
  { name: '2b outside the window (19:00) the minimum is bbb.minHosts again',
    p: { minHostsSchedule: office }, now: T0 + 8 * HOUR,
    o: observe([active('g1-1', 'a'), off('g1-2', 'a'), off('g1-3', 'b')]),
    want: [] },
  { name: '2c all hosts full and maxHosts reached: no start',
    o: observe([full('g1-1', 'a'), full('g1-2', 'b'), full('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [] },
  { name: '2d surplus, but one host less would be below minHosts 2: no cordon, the mark goes',
    p: { minHosts: 2 },
    o: observe([active('g1-1', 'a'), active('g1-2', 'b'), off('g1-3', 'a')], { marks: { surplusSince: T0 - HOUR } }),
    want: [clearMarks] },
  // regression: PE2b finding F5 (stage pe2, 2026-12-06): after bbb.maxHosts 2 -> 1 the scaler started g1-2, whose
  // Deployment platform eks keeps and whose target groups were deleted. The same observation, the same steps but that one.
  { name: '2f F11 maxHosts 1: g1-2 is outside the configuration and never starts, also while g1-1 drains with nobody serving',
    p: { maxHosts: 1, minHosts: 1 },
    o: observe([active('g1-1', 'a', [meeting('m1', 2)], { desired: 0, instance: { id: 'i-g1-1', lifecycle: 'Terminating:Wait' }, targetHealthy: false }), off('g1-2', 'b')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0, heartbeatAt: T0 } },
      { kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '2e minimum 2: the start goes to the zone with fewer hosts',
    p: { minHosts: 2 },
    o: observe([active('g1-1', 'a'), off('g1-2', 'a'), off('g1-3', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }] },
  // A slot's warm pool is empty while the slot runs, so a start that only fills the
  // minimum leaves the warm slot off; the start for load takes it.
  { name: '2f minimum 2: the emptier zone first, there a slot without a warm pool; the warm instance stays',
    p: { minHosts: 2, maxHosts: 4 },
    o: observe([active('g1-1', 'a'), off('g1-2', 'b', { warm: true, warmSlot: true }), off('g1-3', 'a'), off('g1-4', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-4', desired: 1 }, { kind: 'Tag', slot: 'g1-4', tags: { startedAt: T0 } }] },
  { name: '2g minHosts 1 after a deploy: the minimum host starts on a slot without a warm pool, also while that pool still warms up',
    o: observe([off('g1-1', 'a', { warmSlot: true }), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }] },
  { name: '2h a start for load takes the slot with a ready warm-pool instance first, before the emptier zone',
    o: observe([full('g1-1', 'a'), off('g1-2', 'b'), off('g1-3', 'a', { warm: true, warmSlot: true })], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }, clearMarks] },
  { name: '2i minimum 2 and only the warm slot is off: it starts all the same',
    p: { minHosts: 2, maxHosts: 2 },
    o: observe([active('g1-1', 'a'), off('g1-2', 'b', { warm: true, warmSlot: true })]),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }] },

  // 3. At most one scale-in at a time; hysteresis scaleInHoldMin.
  { name: '3a surplus seen for the first time: only the mark',
    o: observe([active('g1-1', 'a', [meeting('a', 10)]), active('g1-2', 'b', [meeting('b', 2)]), active('g1-3', 'a', [meeting('c', 30)])]),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '3b surplus for 14 of 15 minutes: nothing',
    o: observe([active('g1-1', 'a', [meeting('a', 10)]), active('g1-2', 'b', [meeting('b', 2)]), active('g1-3', 'a', [meeting('c', 30)])], { marks: { surplusSince: T0 - 14 * MIN } }),
    want: [] },
  { name: '3c surplus for 15 minutes: one cordon, the host with the fewest participants; the wait starts again',
    o: observe([active('g1-1', 'a', [meeting('a', 10)]), active('g1-2', 'b', [meeting('b', 2)]), active('g1-3', 'a', [meeting('c', 30)])], { marks: { surplusSince: T0 - 15 * MIN } }),
    want: [{ kind: 'Cordon', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '3h equal participants: the warm slot is cordoned first, so that its pool fills again',
    o: observe([active('g1-1', 'a', [meeting('a', 2)]), active('g1-2', 'b', [meeting('b', 2)], { warmSlot: true }), active('g1-3', 'a', [meeting('c', 30)])], { marks: { surplusSince: T0 - 15 * MIN } }),
    want: [{ kind: 'Cordon', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '3d a host is still draining: no second cordon',
    p: { maxHosts: 4 },
    o: observe([active('g1-1', 'a'), active('g1-2', 'b'), active('g1-3', 'a'), cordoned('g1-4', 'b', busy, { drainSince: T0 - HOUR })], { marks: { surplusSince: T0 - HOUR } }),
    want: [] },
  { name: '3e two drained hosts: only one is released this run',
    p: { maxHosts: 4 },
    o: observe([active('g1-1', 'a'), active('g1-2', 'b'), cordoned('g1-3', 'a', [], { drainSince: T0 - HOUR, idleSince: T0 - HOUR }), cordoned('g1-4', 'b', [], { drainSince: T0 - HOUR, idleSince: T0 - HOUR })]),
    want: [{ kind: 'Disable', slot: 'g1-3' }, { kind: 'SetDesired', slot: 'g1-3', desired: 0 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: null, drainSince: null } },
      { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '3f a host still starting: no cordon',
    o: observe([active('g1-1', 'a'), active('g1-2', 'b'), starting('g1-3', 'a', T0 - 5 * MIN)], { marks: { surplusSince: T0 - HOUR } }),
    want: [] },
  { name: '3g free seats to spare but the CPU is high: no cordon',
    o: observe([active('g1-1', 'a', [], { cpuPercent: 80 }), active('g1-2', 'b', [], { cpuPercent: 80 }), off('g1-3', 'a')], { marks: { surplusSince: T0 - HOUR, shortSince: T0 } }),
    want: [] },

  // 4. STARTING counts as coming capacity: no double start.
  { name: '4a one host full, one starting: enough free seats, no start, the mark goes',
    o: observe([full('g1-1', 'a'), starting('g1-2', 'b', T0 - 5 * MIN), off('g1-3', 'a')], { marks: { shortSince: T0 - 2 * MIN } }),
    want: [clearMarks] },
  { name: '4e exactly reserveSeats free: not short',
    o: observe([active('g1-1', 'a', [meeting('a', 60)]), off('g1-2', 'b')]),
    want: [] },
  { name: '4f an overloaded host counts against the free seats: -30 + 70 = 40 free, short: the mark',
    o: observe([active('g1-1', 'a', [meeting('a', 150)]), active('g1-2', 'b', [meeting('b', 50)]), off('g1-3', 'a')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '4b many cameras while a host is starting: the video signal waits',
    o: observe([active('g1-1', 'a', [meeting('v', 10, { videos: 100 })]), starting('g1-2', 'b', T0 - 5 * MIN), off('g1-3', 'a')], { marks: { shortSince: T0 - 2 * MIN } }),
    want: [clearMarks] },
  { name: '4c many cameras and nothing starting, seen in the run before: one start',
    o: observe([active('g1-1', 'a', [meeting('v', 10, { videos: 100 })]), off('g1-2', 'b'), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }, clearMarks] },
  { name: '4d too few free seats for the first time: only the mark (two runs in a row start a host)',
    o: observe([full('g1-1', 'a'), off('g1-2', 'b')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },

  // 5. First take back a cordoned host, then start a new one.
  { name: '5 too few free seats with a cordoned host of the active generation: enable it, start nothing',
    o: observe([full('g1-1', 'a'), cordoned('g1-2', 'b', busy, { drainSince: T0 - 30 * MIN }), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'Enable', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: null } }, clearMarks] },
  { name: '5b a cordoned host of the old generation is not taken back: the start goes to the new one',
    p: { generation: 'g2' },
    o: observe([full('g1-1', 'a'), cordoned('g1-2', 'b', busy, { drainSince: T0 - 30 * MIN }), off('g2-1', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g2-1', desired: 1 }, { kind: 'Tag', slot: 'g2-1', tags: { startedAt: T0 } }, clearMarks] },

  // 6. Scalelite unknown: no scale-in.
  { name: '6a Scalelite unreachable with surplus: no cordon, the mark goes',
    o: observe([active('g1-1', 'a'), active('g1-2', 'b'), active('g1-3', 'a')], { scaleliteReachable: false, marks: { surplusSince: T0 - HOUR } }),
    want: [clearMarks] },
  { name: '6b Scalelite unreachable: a drained idle host is not released',
    o: observe([active('g1-1', 'a'), cordoned('g1-2', 'b', [], { drainSince: T0 - HOUR, idleSince: T0 - HOUR })], { scaleliteReachable: false }),
    want: [] },
  { name: '6c Scalelite unreachable: a waiting hook gets a heartbeat, not CONTINUE',
    o: observe([active('g1-2', 'b'), terminating({ bbb: { meetings: [], processingRecordings: 0 }, tags: { drainSince: T0 - HOUR, idleSince: T0 - HOUR } })], { scaleliteReachable: false }),
    want: [{ kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { heartbeatAt: T0 } }] },
  { name: '6d Scalelite unreachable: the CPU signal still starts a host',
    o: observe([active('g1-1', 'a', [], { cpuPercent: 90 }), off('g1-2', 'b')], { scaleliteReachable: false, marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }, clearMarks] },

  // 7. Hook Terminating:Wait with a meeting: heartbeat, no CONTINUE.
  { name: '7a host terminated by hand with a meeting: cordon and heartbeat, no CONTINUE',
    o: observe([terminating(), active('g1-2', 'b')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0, heartbeatAt: T0 } }] },
  { name: '7b next heartbeat only after heartbeatIntervalMin (19 minutes: none)',
    o: observe([terminating({ server: { state: 'cordoned', online: true, load: 5 }, tags: { startedAt: T0 - 5 * HOUR, drainSince: T0 - HOUR, heartbeatAt: T0 - 19 * MIN } }), active('g1-2', 'b')]),
    want: [] },
  { name: '7c after 20 minutes the next heartbeat',
    o: observe([terminating({ server: { state: 'cordoned', online: true, load: 5 }, tags: { startedAt: T0 - 5 * HOUR, drainSince: T0 - HOUR, heartbeatAt: T0 - 20 * MIN } }), active('g1-2', 'b')]),
    want: [{ kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { heartbeatAt: T0 } }] },
  { name: '7d meeting over and quietMin passed: disable and CONTINUE; desired 1 lets Auto Scaling start a new host',
    o: observe([terminating({ server: { state: 'cordoned', online: true, load: 0 }, bbb: { meetings: [], processingRecordings: 0 }, tags: { startedAt: T0 - 5 * HOUR, drainSince: T0 - HOUR, idleSince: T0 - 10 * MIN, heartbeatAt: T0 - 5 * MIN } }), active('g1-2', 'b')]),
    want: [{ kind: 'Disable', slot: 'g1-1' }, { kind: 'CompleteHook', slot: 'g1-1', instanceId: 'i-g1-1', result: 'CONTINUE' },
      { kind: 'Tag', slot: 'g1-1', tags: { startedAt: T0, drainSince: null, idleSince: null, heartbeatAt: null } }] },

  // 8. Start timed out: BROKEN, the next slot in the other zone.
  { name: '8a started 19 minutes ago: wait',
    o: observe([starting('g1-1', 'a', T0 - 19 * MIN), off('g1-2', 'a'), off('g1-3', 'b')]),
    want: [] },
  { name: '8b started 20 minutes ago: BROKEN, desired 0, and the next start in the other zone',
    o: observe([starting('g1-1', 'a', T0 - 20 * MIN), off('g1-2', 'a'), off('g1-3', 'b')]),
    want: [{ kind: 'MarkBroken', slot: 'g1-1', reason: 'start-timeout' }, { kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, brokenAt: T0 } },
      { kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }] },
  { name: '8c a BROKEN slot is skipped during brokenCooldownMin',
    o: observe([off('g1-1', 'b', { tags: { brokenAt: T0 - 29 * MIN } }), off('g1-2', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }] },
  { name: '8d a host started by hand gets its start time, so that its timeout counts',
    o: observe([active('g1-1', 'a'), starting('g1-2', 'b', T0, { tags: {} })]),
    want: [{ kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }] },

  // 9. New generation active: scale-out only there, scale-in prefers the old one.
  { name: '9a generation g2 active: the start goes to g2, never to the free g1 slot',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]), off('g1-3', 'a', { warm: true }), off('g2-1', 'a'), off('g2-2', 'b'), off('g2-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g2-1', desired: 1 }, { kind: 'Tag', slot: 'g2-1', tags: { startedAt: T0 } }, clearMarks] },
  { name: '9b generation g2 active: the scale-in takes the g1 host even with more participants',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 10)]), active('g2-1', 'a', [meeting('y', 2)]), active('g2-2', 'b')], { marks: { surplusSince: T0 - 20 * MIN } }),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '9c same generation and participants: the oldest host goes first; its quiet time counts from the cordon',
    o: observe([active('g1-1', 'a', [], { tags: { startedAt: T0 - 2 * HOUR } }), active('g1-2', 'b', [], { tags: { startedAt: T0 - 9 * HOUR, idleSince: T0 - 5 * HOUR } }), active('g1-3', 'a', [], { tags: { startedAt: T0 - 3 * HOUR } })], { marks: { surplusSince: T0 - 20 * MIN } }),
    want: [{ kind: 'Cordon', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: T0, idleSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },

  // 9: the generation change, one host after the other with at most maxHosts + 1 (rules 9a to 9d).
  { name: '9 rule 9a: g1 hosts serve, nothing comes or drains: a g2 host starts beyond maxHosts, in the emptier zone',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]), active('g1-3', 'a', [meeting('z', 100)]), off('g2-1', 'a'), off('g2-2', 'b'), off('g2-3', 'a')]),
    want: [{ kind: 'SetDesired', slot: 'g2-2', desired: 1 }, { kind: 'Tag', slot: 'g2-2', tags: { startedAt: T0 } }] },
  { name: '9 rule 9a: the replacement is still starting: no second one',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]), active('g1-3', 'a', [meeting('z', 100)]), off('g2-1', 'a'), starting('g2-2', 'b', T0 - 5 * MIN), off('g2-3', 'a')]),
    want: [] },
  { name: '9 rule 9a: the g2 host is lost (Scalelite offline, its API silent): no second replacement while it is unclear',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]),
      active('g2-1', 'a', [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false }), off('g2-2', 'b'), off('g2-3', 'a')]),
    want: [{ kind: 'Tag', slot: 'g2-1', tags: { offlineSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '9 rule 9a: a g1 host still drains: no replacement start yet',
    p: { generation: 'g2' },
    o: observe([cordoned('g1-1', 'a', busy, { drainSince: T0 - HOUR }), active('g1-2', 'b', [meeting('y', 50)]), active('g1-3', 'a', [meeting('z', 50)]), off('g2-1', 'a'), off('g2-2', 'b'), off('g2-3', 'a')]),
    want: [] },
  { name: '9 rule 9a: Scalelite unreachable: no replacement start',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]), off('g2-1', 'a'), off('g2-2', 'b')], { scaleliteReachable: false }),
    want: [] },
  { name: '9 rule 9a: every g2 slot BROKEN: no start, the g1 hosts serve on',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]), off('g2-1', 'a', { tags: { brokenAt: T0 - 10 * MIN } }), off('g2-2', 'b', { tags: { brokenAt: T0 - 5 * MIN } })]),
    want: [{ kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '9 rule 9b: the g2 host is ACTIVE with four hosts on (maxHosts + 1): the g1 host with the fewest participants is cordoned, no second start',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 10)]), active('g1-2', 'b', [meeting('y', 30)]), active('g1-3', 'a', [meeting('z', 50)]), active('g2-1', 'b'), off('g2-2', 'b'), off('g2-3', 'a')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '9 rule 9b: no g2 host serves (every g2 slot BROKEN): the surplus waits for scaleInHoldMin as before',
    p: { generation: 'g2', maxHosts: 2 },
    o: observe([active('g1-1', 'a', [meeting('x', 10)]), active('g1-2', 'b', [meeting('y', 10)]), off('g2-1', 'a', { tags: { brokenAt: T0 - 10 * MIN } }), off('g2-2', 'b', { tags: { brokenAt: T0 - 10 * MIN } })]),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '9 rule 9b: the g2 host is only READY: it is registered, no g1 host is cordoned',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 10)]), active('g1-2', 'b', [meeting('y', 30)]), starting('g2-1', 'b', T0 - 6 * MIN, { targetHealthy: true, bbb: { meetings: [], processingRecordings: 0 } }), off('g2-2', 'a')]),
    want: [{ kind: 'AddServer', slot: 'g2-1' }, { kind: 'Enable', slot: 'g2-1' }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '9 rule 9b: another g1 host still drains: no second cordon (one scale-in at a time)',
    p: { generation: 'g2' },
    o: observe([active('g1-1', 'a', [meeting('x', 10)]), cordoned('g1-2', 'b', busy, { drainSince: T0 - HOUR }), active('g2-1', 'b'), off('g2-2', 'a')], { marks: { surplusSince: T0 - 5 * MIN } }),
    want: [] },
  { name: '9 rule 9b: one host less would leave fewer free seats than reserveSeats (no surplus): no cordon',
    p: { generation: 'g2', maxHosts: 2 },
    o: observe([active('g1-1', 'a', [meeting('x', 100)]), active('g1-2', 'b', [meeting('y', 100)]), active('g2-1', 'b', [meeting('z', 90)]), off('g2-2', 'a')]),
    want: [] },
  { name: '9 rule 9b on the way back: generation g1 active (the config, not the highest number): the g2 host is cordoned',
    p: { generation: 'g1', maxHosts: 2 },
    o: observe([active('g1-1', 'a', [meeting('x', 20)]), active('g1-2', 'b', [meeting('y', 30)]), active('g2-1', 'b', [meeting('z', 10)]), off('g2-2', 'a')]),
    want: [{ kind: 'Cordon', slot: 'g2-1' }, { kind: 'Tag', slot: 'g2-1', tags: { drainSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '9 rule 9c: a g1 host in its termination hook with desired 1: desired 0 first, then cordon and heartbeat',
    p: { generation: 'g2' },
    o: observe([terminating(), active('g2-1', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Cordon', slot: 'g1-1' }, { kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' },
      { kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0, heartbeatAt: T0 } }] },
  { name: '9 rule 9c: idle g1 host in its hook: desired 0, disable, CONTINUE, and no g1 host takes its place',
    p: { generation: 'g2' },
    o: observe([terminating({ server: { state: 'cordoned', online: true, load: 0 }, bbb: { meetings: [], processingRecordings: 0 }, tags: { startedAt: T0 - 5 * HOUR, drainSince: T0 - HOUR, idleSince: T0 - 10 * MIN, heartbeatAt: T0 - 5 * MIN } }), active('g2-1', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Disable', slot: 'g1-1' }, { kind: 'CompleteHook', slot: 'g1-1', instanceId: 'i-g1-1', result: 'CONTINUE' },
      { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null, idleSince: null, heartbeatAt: null } }] },
  { name: '9 rule 9c: with Scalelite unreachable too: desired 0 releases nobody, the hook holds the host',
    p: { generation: 'g2' },
    o: observe([terminating({ tags: { drainSince: T0 - HOUR, heartbeatAt: T0 - 30 * MIN } }), active('g2-1', 'b')], { scaleliteReachable: false }),
    want: [{ kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { heartbeatAt: T0 } }] },
  { name: '9 rule 9d: seats short and every g2 slot BROKEN: the cordoned g1 host comes back',
    p: { generation: 'g2' },
    o: observe([full('g1-1', 'a'), cordoned('g1-2', 'b', busy, { drainSince: T0 - 30 * MIN }), off('g2-1', 'a', { tags: { brokenAt: T0 - 10 * MIN } }), off('g2-2', 'b', { tags: { brokenAt: T0 - 10 * MIN } }), off('g2-3', 'a', { tags: { brokenAt: T0 - 5 * MIN } })], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'Enable', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: null } }, clearMarks] },
  // F11-verify N1 (mutant V7): 9d counts only the slots of the configuration. g2-4 is OFF but outside maxHosts 3, so
  // it is no start 9d may wait for: the cordoned g1 host comes back, and g2-4 stays off.
  { name: '9 rule 9d F11: every g2 slot of the configuration BROKEN, g2-4 outside it OFF: the cordoned g1 host comes back',
    p: { generation: 'g2', maxHosts: 3 },
    o: observe([full('g1-1', 'a'), cordoned('g1-2', 'b', busy, { drainSince: T0 - 30 * MIN }), off('g2-1', 'a', { tags: { brokenAt: T0 - 10 * MIN } }), off('g2-2', 'b', { tags: { brokenAt: T0 - 10 * MIN } }), off('g2-3', 'a', { tags: { brokenAt: T0 - 5 * MIN } }), off('g2-4', 'b')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'Enable', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: null } }, clearMarks] },
  { name: '9 rule 9d: seats short with maxHosts on: the cordoned g1 host comes back, and a g2 host starts as the one more',
    p: { generation: 'g2' },
    o: observe([full('g1-1', 'a'), cordoned('g1-2', 'b', busy, { drainSince: T0 - 30 * MIN }), full('g2-1', 'a'), off('g2-2', 'b'), off('g2-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'Enable', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: null } },
      { kind: 'SetDesired', slot: 'g2-2', desired: 1 }, { kind: 'Tag', slot: 'g2-2', tags: { startedAt: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },

  // 10. A meeting longer than drainNotifyHours on a draining host: one notice, never an end.
  { name: '10a meeting of 12 hours on a cordoned host: one notice, its tag written first',
    o: observe([cordoned('g1-1', 'a', [meeting('long', 3, { startedAt: T0 - 12 * HOUR })], { drainSince: T0 - HOUR }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { notified: ['long'] } }, { kind: 'Notify', slot: 'g1-1', topic: 'longMeeting', meetingId: 'long', hours: 12, participants: 3, meetings: 1 }] },
  { name: '10b 11 hours 59 minutes: no notice yet',
    o: observe([cordoned('g1-1', 'a', [meeting('long', 3, { startedAt: T0 - 12 * HOUR + MIN })], { drainSince: T0 - HOUR }), active('g1-2', 'b')]),
    want: [] },
  { name: '10c already reported: no second notice; an ended meeting leaves the list with the next notice',
    o: observe([cordoned('g1-1', 'a', [meeting('long', 3, { startedAt: T0 - 20 * HOUR }), meeting('new', 1, { startedAt: T0 - 13 * HOUR })], { drainSince: T0 - HOUR, notified: ['gone', 'long'] }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { notified: ['long', 'new'] } }, { kind: 'Notify', slot: 'g1-1', topic: 'longMeeting', meetingId: 'new', hours: 13, participants: 1, meetings: 2 }] },
  { name: '10d a long meeting on a host that is not draining is nobody\'s problem: no notice',
    o: observe([active('g1-1', 'a', [meeting('long', 3, { startedAt: T0 - 30 * HOUR })])]),
    want: [] },

  // Failure table 4.5.
  { name: '4.5 scaler down for 30 minutes: the next run continues where the drain stands',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - 40 * MIN }), active('g1-2', 'b')]),
    want: [{ kind: 'Disable', slot: 'g1-1' }, { kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null } }] },
  { name: '4.5 aborted after Disable: the next run sets desired 0 without a second Disable',
    o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - 15 * MIN }, { server: { state: 'disabled', online: true, load: 0 } }), active('g1-2', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null } }] },
  { name: '4.5 a healthy new host: addServer, then enable',
    o: observe([active('g1-1', 'a'), starting('g1-2', 'b', T0 - 6 * MIN, { targetHealthy: true })]),
    want: [{ kind: 'AddServer', slot: 'g1-2' }, { kind: 'Enable', slot: 'g1-2' }] },
  { name: '4.5 aborted after addServer: only enable',
    o: observe([active('g1-1', 'a'), starting('g1-2', 'b', T0 - 6 * MIN, { targetHealthy: true, server: { state: 'disabled', online: false, load: 0 } })]),
    want: [{ kind: 'Enable', slot: 'g1-2' }] },
  { name: '4.5 host crashed: the first run only notes it',
    o: observe([active('g1-1', 'a', [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false }), off('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { offlineSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '4.5 host gone for offlineBrokenMin: BROKEN, desired 0, a new host in the other zone',
    o: observe([active('g1-1', 'a', [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false, tags: { startedAt: T0 - 5 * HOUR, offlineSince: T0 - 3 * MIN } }), off('g1-2', 'b')]),
    want: [{ kind: 'MarkBroken', slot: 'g1-1', reason: 'offline' }, { kind: 'Disable', slot: 'g1-1' }, { kind: 'SetDesired', slot: 'g1-1', desired: 0 },
      { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, offlineSince: null, brokenAt: T0 } },
      { kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } }] },
  { name: '4.5 the host is back before offlineBrokenMin: its offline mark goes',
    o: observe([active('g1-1', 'a', [], { tags: { startedAt: T0 - 5 * HOUR, offlineSince: T0 - 2 * MIN } })]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { offlineSince: null } }] },
  { name: '4.5 desired 0 but still enabled in Scalelite (set by hand): cordon it, the hook does the rest',
    o: observe([active('g1-1', 'a', busy, { desired: 0 }), active('g1-2', 'b')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: T0 } }] },
  { name: '4.5 an instance in Terminating (hook done) gets no more hook steps',
    o: observe([active('g1-1', 'a', [], { instance: { id: 'i-g1-1', lifecycle: 'Terminating' }, server: { state: 'disabled', online: false, load: 0 }, targetHealthy: false, tags: {} }), active('g1-2', 'b')]),
    want: [] },
  { name: '4.5 a slot that is off but still enabled in Scalelite (after a crash) is disabled',
    o: observe([active('g1-1', 'a'), off('g1-2', 'b', { server: { state: 'enabled', online: false, load: 0 } })]),
    want: [{ kind: 'Disable', slot: 'g1-2' }] },
  { name: '4.5 Scalelite reports a host offline but the host answers: not BROKEN',
    o: observe([active('g1-1', 'a', busy, { server: { state: 'enabled', online: false, load: 5 } })]),
    want: [] },
  { name: '4.5 a host in its hook silent for 5 minutes is held, not released (the probe may be what fails)',
    o: observe([terminating({ desired: 0, server: { state: 'cordoned', online: false, load: 0 }, bbb: undefined, tags: { drainSince: T0 - HOUR, offlineSince: T0 - 5 * MIN, heartbeatAt: T0 - MIN } }), active('g1-2', 'b')]),
    want: [] },
  { name: '4.5 a host in its hook that EC2 reports stopped: CONTINUE, its recordings were lost with it',
    o: observe([terminating({ desired: 0, ec2Stopped: true, server: { state: 'cordoned', online: false, load: 0 }, bbb: undefined, tags: { drainSince: T0 - HOUR, offlineSince: T0 - 5 * MIN, heartbeatAt: T0 - MIN } }), active('g1-2', 'b')]),
    want: [{ kind: 'MarkBroken', slot: 'g1-1', reason: 'offline' }, { kind: 'Disable', slot: 'g1-1' }, { kind: 'CompleteHook', slot: 'g1-1', instanceId: 'i-g1-1', result: 'CONTINUE' },
      { kind: 'Tag', slot: 'g1-1', tags: { drainSince: null, offlineSince: null, heartbeatAt: null, brokenAt: T0 } }] },
  { name: '4.5 silent for 5 h 59 min in its hook: still a heartbeat, no CONTINUE',
    o: observe([terminating({ desired: 0, server: { state: 'cordoned', online: false, load: 0 }, bbb: undefined, tags: { drainSince: T0 - 7 * HOUR, offlineSince: T0 - 6 * HOUR + MIN, heartbeatAt: T0 - 20 * MIN } }), active('g1-2', 'b')]),
    want: [{ kind: 'HeartbeatHook', slot: 'g1-1', instanceId: 'i-g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { heartbeatAt: T0 } }] },
  { name: '4.5 silent for SILENT_RELEASE_HOURS (6 h) in its hook: released all the same, BROKEN',
    o: observe([terminating({ desired: 0, server: { state: 'cordoned', online: false, load: 0 }, bbb: undefined, tags: { drainSince: T0 - 7 * HOUR, offlineSince: T0 - 6 * HOUR, heartbeatAt: T0 - 5 * MIN } }), active('g1-2', 'b')]),
    want: [{ kind: 'MarkBroken', slot: 'g1-1', reason: 'offline' }, { kind: 'Disable', slot: 'g1-1' }, { kind: 'CompleteHook', slot: 'g1-1', instanceId: 'i-g1-1', result: 'CONTINUE' },
      { kind: 'Tag', slot: 'g1-1', tags: { drainSince: null, offlineSince: null, heartbeatAt: null, brokenAt: T0 } }] },
  { name: '4.5 EC2 reports it stopped but the host answers (a stale read): the answer counts, held',
    o: observe([terminating({ desired: 0, ec2Stopped: true, server: { state: 'cordoned', online: false, load: 5 }, tags: { drainSince: T0 - HOUR, heartbeatAt: T0 - MIN } }), active('g1-2', 'b')]),
    want: [] },

  // 12. Warm pool and CPU signal.
  { name: '12a a host out of the warm pool waits in the warm-up hook: CONTINUE at once',
    o: observe([active('g1-1', 'a'), starting('g1-2', 'b', T0 - MIN, { instance: { id: 'i-g1-2', lifecycle: 'Pending:Wait' } })]),
    want: [{ kind: 'ProceedHook', slot: 'g1-2', instanceId: 'i-g1-2', hook: 'launch' }] },
  { name: '12b the warm-up hook goes on with Scalelite unreachable too: it holds nobody',
    o: observe([active('g1-1', 'a'), starting('g1-2', 'b', T0 - MIN, { instance: { id: 'i-g1-2', lifecycle: 'Pending:Wait' } })], { scaleliteReachable: false }),
    want: [{ kind: 'ProceedHook', slot: 'g1-2', instanceId: 'i-g1-2', hook: 'launch' }] },
  { name: '12c warm-pool instances in the termination hook: CONTINUE at once, no meeting check; they are no capacity',
    o: observe([active('g1-1', 'a', [meeting('a', 100)]), off('g1-2', 'b', { warmWaiting: ['i-w1', 'i-w2'] })]),
    want: [{ kind: 'ProceedHook', slot: 'g1-2', instanceId: 'i-w1', hook: 'warm' }, { kind: 'ProceedHook', slot: 'g1-2', instanceId: 'i-w2', hook: 'warm' },
      { kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '12d a warm-pool instance in the termination hook with Scalelite unreachable: CONTINUE all the same',
    o: observe([active('g1-1', 'a'), off('g1-2', 'b', { warmWaiting: ['i-w1'] })], { scaleliteReachable: false }),
    want: [{ kind: 'ProceedHook', slot: 'g1-2', instanceId: 'i-w1', hook: 'warm' }] },
  { name: '12e a warm slot of the old generation is never started: the start goes to the active one',
    p: { generation: 'g2', minHosts: 2 },
    o: observe([active('g2-1', 'a'), off('g1-1', 'a', { warm: true }), off('g2-2', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g2-2', desired: 1 }, { kind: 'Tag', slot: 'g2-2', tags: { startedAt: T0 } }] },
  { name: '12f CPU above target on one host, unknown on the other: the known value counts, one start',
    o: observe([active('g1-1', 'a', [meeting('a', 10)], { cpuPercent: 90 }), active('g1-2', 'b', [meeting('b', 10)]), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '12g CPU at the target is not above it: no start',
    o: observe([active('g1-1', 'a', [meeting('a', 10)], { cpuPercent: 70 }), active('g1-2', 'b', [meeting('b', 10)], { cpuPercent: 70 }), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '12h CPU unknown on every host and Scalelite unreachable: nothing starts on unknown data',
    o: observe([active('g1-1', 'a', [meeting('a', 100)]), off('g1-2', 'b')], { scaleliteReachable: false, marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: null } }] },
  { name: '12i CPU of a starting host does not count: only hosts in service carry the signal',
    o: observe([active('g1-1', 'a', [meeting('a', 10)], { cpuPercent: 20 }), starting('g1-2', 'b', T0 - 5 * MIN, { cpuPercent: 99 }), off('g1-3', 'a')]),
    want: [] },

  // 13. Faults found by a review of the scaler, owner-order: 2026-11-16.
  // A fault the serving hosts share must not mark them all BROKEN.
  { name: '13a three serving hosts gone at once (internal path down): a shared fault, none is BROKEN',
    p: { maxHosts: 3 },
    o: observe([lost('g1-1', 'a'), lost('g1-2', 'b'), lost('g1-3', 'a')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '13b two of three gone at once: still more than half, none is BROKEN',
    p: { maxHosts: 3 },
    o: observe([lost('g1-1', 'a'), lost('g1-2', 'b'), active('g1-3', 'a', [meeting('c', 10)])]),
    want: [] },
  { name: '13c two of four look gone (not more than half): the one gone for offlineBrokenMin is BROKEN',
    p: { maxHosts: 4 },
    o: observe([lost('g1-1', 'a', T0 - MIN), lost('g1-2', 'b', T0 - 5 * MIN), active('g1-3', 'a', [meeting('c', 10)]), active('g1-4', 'b', [meeting('d', 10)])]),
    want: [{ kind: 'MarkBroken', slot: 'g1-2', reason: 'offline' }, { kind: 'Disable', slot: 'g1-2' }, { kind: 'SetDesired', slot: 'g1-2', desired: 0 },
      { kind: 'Tag', slot: 'g1-2', tags: { startedAt: null, offlineSince: null, brokenAt: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '13d internal target group unhealthy, the public one healthy: not gone, the offline mark goes',
    o: observe([lost('g1-1', 'a', T0 - 3 * MIN, { anyTargetHealthy: true }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { offlineSince: null } }] },
  { name: '13e CPU at cpuTargetPercent contradicts: an overloaded host is not gone',
    o: observe([lost('g1-1', 'a', T0 - 3 * MIN, { cpuPercent: 70 }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { offlineSince: null } }] },
  // A host stuck draining (a recording that never finishes) holds the scale-in back only for drainNotifyHours.
  { name: '13f a host draining 11 hours with a recording in processing still holds the scale-in back',
    p: { maxHosts: 4 },
    o: observe([active('g1-1', 'a', [meeting('a', 10)]), active('g1-2', 'b', [meeting('b', 2)]), active('g1-3', 'a', [meeting('c', 30)]),
      stuckOn('g1-4', 'b', 11)], { marks: { surplusSince: T0 - HOUR } }),
    want: [] },
  { name: '13g after drainNotifyHours (12) it no longer does: one cordon, the stuck host stays',
    p: { maxHosts: 4 },
    o: observe([active('g1-1', 'a', [meeting('a', 10)]), active('g1-2', 'b', [meeting('b', 2)]), active('g1-3', 'a', [meeting('c', 30)]),
      stuckOn('g1-4', 'b', 12)], { marks: { surplusSince: T0 - HOUR } }),
    want: [{ kind: 'Cordon', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '13h a stuck old host does not stop the generation change: the replacement starts (9a)',
    p: { generation: 'g2' },
    o: observe([stuckOn('g1-1', 'a', 13), active('g1-2', 'b', [meeting('y', 90)]), active('g1-3', 'a', [meeting('z', 90)]), off('g2-1', 'a'), off('g2-2', 'b'), off('g2-3', 'a')]),
    want: [{ kind: 'SetDesired', slot: 'g2-2', desired: 1 }, { kind: 'Tag', slot: 'g2-2', tags: { startedAt: T0 } }] },
  { name: '13i a stuck host beside a host that drains normally: no second cordon',
    p: { maxHosts: 4 },
    o: observe([active('g1-1', 'a', [meeting('a', 10)]), active('g1-2', 'b', [meeting('b', 2)]), cordoned('g1-3', 'a', busy, { drainSince: T0 - HOUR }), stuckOn('g1-4', 'b', 20)], { marks: { surplusSince: T0 - HOUR } }),
    want: [] },
  // The documented behaviour (cdk/README.md, Operations: use cordon).
  { name: '13j a server of a running slot disabled by hand is enabled again; only cordon takes it out',
    o: observe([active('g1-1', 'a', [meeting('m1', 20)]), active('g1-2', 'b', [meeting('m2', 10)], { server: { state: 'disabled', online: true, load: 10 } })]),
    want: [{ kind: 'Enable', slot: 'g1-2' }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  // A start for load starts what the missing seats need, in one run.
  { name: '13k 300 participants on one host of 120 seats, seen twice: both free slots start in one run',
    o: observe([active('g1-1', 'a', [meeting('big', 300)]), off('g1-2', 'b'), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } },
      { kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }, clearMarks] },
  { name: '13l a starting host covers only its own 120 seats: -180 + 120 still needs one more',
    o: observe([active('g1-1', 'a', [meeting('big', 300)]), starting('g1-2', 'b', T0 - 2 * MIN), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }, clearMarks] },
  { name: '13m 900 participants want 7 hosts, maxHosts 3 allows 2',
    o: observe([active('g1-1', 'a', [meeting('huge', 900)]), off('g1-2', 'b'), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: T0 } },
      { kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }, { kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  { name: '13n the same 300, seen for the first time: only the mark (two runs in a row, as before)',
    o: observe([active('g1-1', 'a', [meeting('big', 300)]), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: T0, surplusSince: null } }] },
  // The video and CPU signals read the least loaded host, where the next meeting goes.
  { name: '13o 150 cameras on one host, none on the other (average 75 > 60): no start',
    o: observe([active('g1-1', 'a', [meeting('v', 10, { videos: 150 })]), active('g1-2', 'b', [meeting('w', 10)]), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '13p CPU 95 on one host, 50 on the other (average 72.5 > 70): no start',
    o: observe([active('g1-1', 'a', [meeting('a', 10)], { cpuPercent: 95 }), active('g1-2', 'b', [meeting('b', 10)], { cpuPercent: 50 }), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  { name: '13q both hosts above the camera target: one start',
    o: observe([active('g1-1', 'a', [meeting('v', 10, { videos: 70 })]), active('g1-2', 'b', [meeting('w', 10, { videos: 61 })]), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: T0 } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: T0 } }] },
  // Found by the simulation of a generation change (seed 21) while writing the long-meeting notices: a cordoned host reports a long meeting
  // and is taken back in the same run; the notice goes, and there is no notified tag left to write.
  { name: '13r a cordoned host with a new long meeting taken back in the same run: the notice, the enable, no notified tag',
    o: observe([full('g1-1', 'a'), cordoned('g1-2', 'b', [meeting('long', 3, { startedAt: T0 - 13 * HOUR })], { drainSince: T0 - HOUR }), off('g1-3', 'a')], { marks: { shortSince: T0 - MIN } }),
    want: [{ kind: 'Notify', slot: 'g1-2', topic: 'longMeeting', meetingId: 'long', hours: 13, participants: 3, meetings: 1 }, { kind: 'Enable', slot: 'g1-2' },
      { kind: 'Tag', slot: 'g1-2', tags: { drainSince: null } }, clearMarks] },

  // 14. Maintenance (rule 10): inside a window, a host of the active generation older than hostMaxAgeHours is replaced
  // one at a time; nobody leaves a meeting for it. NIGHT is Friday 03:00 Berlin, inside the nightly window.
  { name: '14a an aged host alone, no surplus without it: a replacement starts in the other zone (10a)',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a'), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Tag', slot: 'g1-2', tags: { startedAt: NIGHT } }] },
  { name: '14b the same host outside the window (Thursday 11:00): nothing',
    p: { maintenance: nightly },
    o: observe([aged('g1-1', 'a'), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [] },
  { name: '14c the same host inside the window without a maintenance block: nothing',
    now: NIGHT,
    o: observe([aged('g1-1', 'a'), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [] },
  { name: '14d a host one hour short of hostMaxAgeHours inside the window: nothing',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [], 167), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [] },
  { name: '14e the replacement is ACTIVE: the aged host is cordoned at once, its meeting stays (10b)',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [nightMeeting('m1', 5)]), young('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: NIGHT } }] },
  { name: '14f two aged hosts beside a young one: the empty aged host goes first',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [nightMeeting('m1', 5)]), aged('g1-2', 'b'), young('g1-3', 'a')]),
    want: [{ kind: 'Cordon', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: NIGHT, idleSince: NIGHT } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: NIGHT } }] },
  { name: '14g an aged host drains: no second one is cordoned and no replacement starts',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([cordoned('g1-1', 'a', [nightMeeting('m1', 5)], { drainSince: NIGHT - 10 * MIN }, { launchedAt: NIGHT - 200 * HOUR }), aged('g1-2', 'b'), young('g1-3', 'a')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: NIGHT } }] },
  { name: '14h only aged hosts and a surplus: no replacement; the scale-in waits for scaleInHoldMin',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a'), aged('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: null, surplusSince: NIGHT } }] },
  { name: '14i the same after scaleInHoldMin: one aged host is cordoned like any scale-in',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a'), aged('g1-2', 'b'), off('g1-3', 'a')], { marks: { surplusSince: NIGHT - 15 * MIN } }),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: NIGHT, idleSince: NIGHT } }, clearMarks] },
  { name: '14j seats short beside a cordoned aged host: a free slot starts, the aged host stays cordoned (10c)',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([young('g1-1', 'a', [nightMeeting('m-g1-1', 120)]), cordoned('g1-2', 'b', [nightMeeting('m1', 5)], { drainSince: NIGHT - 10 * MIN }, { launchedAt: NIGHT - 200 * HOUR }), off('g1-3', 'a')],
      { marks: { shortSince: NIGHT - MIN } }),
    want: [{ kind: 'SetDesired', slot: 'g1-3', desired: 1 }, { kind: 'Tag', slot: 'g1-3', tags: { startedAt: NIGHT } }, clearMarks] },
  { name: '14k seats short and no slot can start: the cordoned aged host comes back (10c, as 9d)',
    p: { maintenance: nightly, maxHosts: 2 }, now: NIGHT,
    o: observe([young('g1-1', 'a', [nightMeeting('m-g1-1', 120)]), cordoned('g1-2', 'b', [nightMeeting('m1', 5)], { drainSince: NIGHT - 10 * MIN }, { launchedAt: NIGHT - 200 * HOUR })],
      { marks: { shortSince: NIGHT - MIN } }),
    want: [{ kind: 'Enable', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: null } }, clearMarks] },
  { name: '14l maxHosts 1: no slot for a replacement, the aged host stays',
    p: { maintenance: nightly, maxHosts: 1 }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [nightMeeting('m1', 5)])]),
    want: [] },
  { name: '14m seats short at night: no replacement start for age; the start for load follows its own rule',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [nightMeeting('m1', 120)]), off('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'SetMarks', marks: { shortSince: NIGHT, surplusSince: null } }] },
  // 10e (M02, owner-order: 2026-11-18, O-11): the cordon of an aged host posts the chat message into each meeting.
  { name: '14o the cordon of an aged host with maintenance.chatMessage: one Chat per meeting, oldest first, after the tags',
    p: { maintenance: { ...nightly, chatMessage: 'Maintenance notice' } }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [nightMeeting('m2', 3, 'room-2', 10), nightMeeting('m1', 5, 'room-1', 40), nightMeeting('m3', 1)]), young('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: NIGHT } },
      { kind: 'Chat', slot: 'g1-1', meetingId: 'room-1' }, { kind: 'Chat', slot: 'g1-1', meetingId: 'room-2' }] },
  { name: '14p the same without chatMessage: the cordon alone',
    p: { maintenance: nightly }, now: NIGHT,
    o: observe([aged('g1-1', 'a', [nightMeeting('m1', 5, 'room-1')]), young('g1-2', 'b'), off('g1-3', 'a')]),
    want: [{ kind: 'Cordon', slot: 'g1-1' }, { kind: 'Tag', slot: 'g1-1', tags: { drainSince: NIGHT } }] },
  { name: '14q a scale-in of a young host after scaleInHoldMin: no Chat, it is not closed for its age',
    p: { maintenance: { ...nightly, chatMessage: 'Maintenance notice' } }, now: NIGHT,
    o: observe([young('g1-1', 'a', [nightMeeting('m1', 5, 'room-1')]), young('g1-2', 'b'), off('g1-3', 'a')], { marks: { surplusSince: NIGHT - 15 * MIN } }),
    want: [{ kind: 'Cordon', slot: 'g1-2' }, { kind: 'Tag', slot: 'g1-2', tags: { drainSince: NIGHT, idleSince: NIGHT } }, clearMarks] },
  { name: '14n a generation change inside the window: 9a starts as before, rule 10 adds nothing',
    p: { maintenance: nightly, generation: 'g2' }, now: NIGHT,
    o: observe([aged('g1-1', 'a'), aged('g2-1', 'b'), off('g2-2', 'a'), off('g2-3', 'b')]),
    want: [{ kind: 'SetDesired', slot: 'g2-2', desired: 1 }, { kind: 'Tag', slot: 'g2-2', tags: { startedAt: NIGHT } }, { kind: 'SetMarks', marks: { shortSince: null, surplusSince: NIGHT } }] },
  // Gap A7 of the verification of !119: 10a starts only up to maxHosts, never maxHosts + 1 as 9a may. A host of another
  // generation stuck draining keeps its desired 1 and does not hold 10a back, so it alone fills the second of maxHosts 2.
  { name: '14o maxHosts 2, an old host stuck draining beside the aged one: no replacement beyond maxHosts',
    p: { maintenance: nightly, generation: 'g2', maxHosts: 2 }, now: NIGHT,
    o: observe([stuckOn('g1-1', 'a', 13), aged('g2-1', 'b'), off('g2-2', 'a')]),
    want: [] },
];

for (const row of rows) {
  test(row.name, () => {
    const p = params(row.p);
    const now = row.now ?? T0;
    const first = decide(row.o, p, now);
    assert.deepEqual(steps(first), row.want);
    // 11. The same state again gives the same steps, and the state they produce gives none.
    assert.deepEqual(decide(row.o, p, now), first);
    assert.deepEqual(steps(decide(apply(row.o, first), p, now)), []);
  });
}

test('10e over 48 hourly runs a meeting that never ends gets exactly one notice and keeps its host', () => {
  const p = params();
  let o = observe([cordoned('g1-1', 'a', [meeting('endless', 4, { startedAt: T0 })], { drainSince: T0 }), active('g1-2', 'b')]);
  const notices: Action[] = [];
  for (let h = 0; h <= 48; h++) {
    const actions = decide(o, p, T0 + h * HOUR);
    notices.push(...actions.filter((a) => a.kind === 'Notify'));
    assert.ok(!actions.some((a) => (a.kind === 'SetDesired' && a.slot === 'g1-1') || (a.kind === 'Disable' && a.slot === 'g1-1')), `hour ${h}`);
    o = apply(o, actions);
  }
  assert.deepEqual(notices, [{ kind: 'Notify', slot: 'g1-1', topic: 'longMeeting', meetingId: 'endless', hours: 12, participants: 4, meetings: 1 }]);
});

// owner-order: 2026-11-16.
test('13 two hosts gone for offlineBrokenMin among four: one BROKEN, the next one offlineBrokenMin later; a shared fault is logged', () => {
  const p = params({ maxHosts: 4 });
  const o = observe([lost('g1-1', 'a'), lost('g1-2', 'b', T0 - 5 * MIN), active('g1-3', 'a', [meeting('c', 10)]), active('g1-4', 'b', [meeting('d', 10)])]);
  const broken = (actions: Action[]) => actions.flatMap((a) => (a.kind === 'MarkBroken' ? [a.slot] : []));
  const first = decide(o, p, T0);
  assert.deepEqual(broken(first), ['g1-2']);
  const after = apply(o, first);
  assert.deepEqual(broken(decide(after, p, T0 + 2 * MIN)), [], 'two minutes after the last mark');
  assert.deepEqual(broken(decide(after, p, T0 + 3 * MIN)), ['g1-1']);
  const lines: string[] = [];
  assert.deepEqual(broken(decide(observe([lost('g1-1', 'a'), lost('g1-2', 'b'), lost('g1-3', 'a')]), params(), T0, (l) => lines.push(l))), []);
  assert.deepEqual(lines, ['3 of 3 serving hosts look gone at once (g1-1, g1-2, g1-3): a shared fault, none is marked BROKEN']);
  // One serving host is no quorum: when it is gone, it is replaced as before.
  assert.deepEqual(broken(decide(observe([lost('g1-1', 'a'), off('g1-2', 'b')]), params(), T0)), ['g1-1']);
});

test('13 a host in its hook whose API stays silent for 5 hours: a heartbeat every heartbeatIntervalMin, never CONTINUE', () => {
  const p = params();
  let o = observe([terminating({ desired: 0, server: { state: 'cordoned', online: false, load: 0 }, bbb: undefined, tags: { drainSince: T0 } }), active('g1-2', 'b')]);
  let heartbeats = 0;
  for (let m = 0; m < 5 * 60; m++) {
    const actions = decide(o, p, T0 + m * MIN);
    assert.ok(!actions.some((a) => a.kind === 'CompleteHook' || a.kind === 'MarkBroken'), `minute ${m}`);
    heartbeats += actions.filter((a) => a.kind === 'HeartbeatHook').length;
    o = apply(o, actions);
  }
  assert.equal(heartbeats, (5 * 60) / p.heartbeatIntervalMin);
});

test('13 40 long meetings on one host: 28 notices (the tag holds 28), the rest once places free up, none twice', () => {
  const p = params();
  const meetings = Array.from({ length: 40 }, (_, i) => meeting(`m${String(i).padStart(2, '0')}`, 2, { startedAt: T0 - 13 * HOUR - (i % 20) * MIN }));
  let o = observe([cordoned('g1-1', 'a', meetings, { drainSince: T0 - HOUR }), active('g1-2', 'b')]);
  const notices = (actions: Action[]) => actions.flatMap((a) => (a.kind === 'Notify' ? [a.meetingId] : []));
  const first = decide(o, p, T0);
  const sent = notices(first);
  assert.equal(sent.length, 28);
  // Oldest first: the 20 start times repeat, so the two meetings of each of the 14 oldest minutes.
  assert.deepEqual(sent.slice(0, 2), ['m19', 'm39']);
  const tag = first.find((a) => a.kind === 'Tag' && a.slot === 'g1-1') as Extract<Action, { kind: 'Tag' }>;
  assert.deepEqual(tag.tags.notified, sent);
  assert.ok(first.indexOf(tag) < first.findIndex((a) => a.kind === 'Notify'), 'the tag before the mails');
  o = apply(o, first);
  assert.deepEqual(notices(decide(o, p, T0 + MIN)), [], 'no repeat while all 40 run');
  // Five reported meetings end: five of the others get their notice, once.
  const ended = new Set(sent.slice(0, 5));
  o = { ...o, slots: o.slots.map((s) => (s.slot === 'g1-1' ? { ...s, bbb: { meetings: s.bbb!.meetings.filter((m) => !ended.has(m.id)), processingRecordings: 0 } } : s)) };
  const next = decide(o, p, T0 + 2 * MIN);
  assert.equal(notices(next).length, 5);
  assert.ok(notices(next).every((id) => !sent.includes(id)));
  assert.deepEqual(notices(decide(apply(o, next), p, T0 + 3 * MIN)), []);
});

test('metrics of the run', () => {
  const p = params();
  const o = observe([
    active('g1-1', 'a', [meeting('a', 30, { videos: 4 })]),
    active('g1-2', 'b', [meeting('b', 10, { videos: 2 })], { bbb: { meetings: [meeting('b', 10, { videos: 2 })], processingRecordings: 1 } }),
    cordoned('g1-3', 'a', busy, { drainSince: T0 - 3 * HOUR }),
  ]);
  assert.deepEqual(metrics(decide(o, p, T0)), {
    ScalerHeartbeat: 1, ActiveHosts: 2, CordonedHosts: 1, StartingHosts: 0, ProcessingRecordings: 1,
    TotalLoad: 45, FreeSeats: 90 + 110, VideosPerHost: 3, DrainHours: 3, BrokenSlots: 0,
  });
  const ready = observe([active('g1-1', 'a'), starting('g1-2', 'b', T0 - 6 * MIN, { targetHealthy: true })]);
  assert.equal(metrics(decide(ready, p, T0)).RegistrationSeconds, 360);
  const unknown = metrics(decide({ ...o, scaleliteReachable: false }, p, T0));
  assert.equal('FreeSeats' in unknown || 'TotalLoad' in unknown || 'VideosPerHost' in unknown, false);
});

test('metrics of a generation change (rules 9e, 9f): RetiringHosts only while old slots exist, BrokenSlots with this run\'s marks', () => {
  const p = params({ generation: 'g2' });
  // g1-1 serves, g1-2 is off, g1-3 has desired 0 but its instance still waits in the hook: two of three still there.
  const changing = observe([active('g1-1', 'a'), off('g1-2', 'b'), active('g1-3', 'a', busy, { desired: 0, instance: { id: 'i-g1-3', lifecycle: 'Terminating:Wait' }, targetHealthy: false }),
    active('g2-1', 'b'), starting('g2-2', 'a', T0 - 20 * MIN), off('g2-3', 'b', { tags: { brokenAt: T0 - 29 * MIN } })]);
  const m = metrics(decide(changing, p, T0));
  // g2-2 timed out in this run, g2-3 is still cooling down.
  assert.deepEqual([m.RetiringHosts, m.BrokenSlots], [2, 2]);
  const empty = metrics(decide(observe([off('g1-1', 'a'), off('g1-2', 'b', { warm: true }), active('g2-1', 'b')]), p, T0));
  assert.deepEqual([empty.RetiringHosts, empty.BrokenSlots], [0, 0]);
  // One generation only: no RetiringHosts at all, so that the alarm generation-empty stays quiet.
  assert.equal('RetiringHosts' in metrics(decide(observe([active('g2-1', 'b'), off('g2-2', 'a')]), p, T0)), false);
  assert.equal(metrics(decide(observe([active('g1-1', 'a'), off('g1-2', 'b', { tags: { brokenAt: T0 - 30 * MIN } })]), params(), T0)).BrokenSlots, 0, 'cooldown over');
});

test('slot states', () => {
  const p = params();
  const cases: [string, Parameters<typeof classify>[0], boolean, ReturnType<typeof classify>][] = [
    ['no instance, desired 0', off('g1-1', 'a'), true, 'OFF'],
    ['broken within the cooldown', off('g1-1', 'a', { tags: { brokenAt: T0 - 29 * MIN } }), true, 'BROKEN'],
    ['broken after the cooldown', off('g1-1', 'a', { tags: { brokenAt: T0 - 30 * MIN } }), true, 'OFF'],
    ['desired 1, target not healthy', starting('g1-1', 'a', T0), true, 'STARTING'],
    ['healthy, not in Scalelite', starting('g1-1', 'a', T0, { targetHealthy: true }), true, 'READY'],
    ['enabled, not yet polled', active('g1-1', 'a', [], { server: { state: 'enabled', online: false, load: 0 } }), true, 'READY'],
    ['enabled and online', active('g1-1', 'a'), true, 'ACTIVE'],
    ['cordoned', cordoned('g1-1', 'a', [], {}), true, 'CORDONED'],
    ['disabled by the poller while draining', cordoned('g1-1', 'a', [], { drainSince: T0 }, { server: { state: 'disabled', online: true, load: 0 } }), true, 'CORDONED'],
    ['desired 0 with its instance still there', active('g1-1', 'a', [], { desired: 0 }), true, 'RETIRING'],
    ['Terminating:Wait', terminating(), true, 'TERMINATING'],
    ['Terminating after the hook', active('g1-1', 'a', [], { instance: { id: 'i-g1-1', lifecycle: 'Terminating' } }), true, 'TERMINATING'],
    ['Scalelite unknown, healthy', active('g1-1', 'a'), false, 'ACTIVE'],
    ['Scalelite unknown, draining by its tag', cordoned('g1-1', 'a', [], { drainSince: T0 }), false, 'CORDONED'],
  ];
  for (const [name, slot, known, want] of cases) assert.equal(classify(slot, known, p, T0), want, name);
  assert.throws(() => decide(observe([off('host-1', 'a')]), p, T0), /not a slot name: "host-1"/);
});

test('schedule minimum: local time with summer time, overlapping windows take the highest, never above maxHosts', () => {
  const p = params({ maxHosts: 4, minHostsSchedule: { timeZone: 'Europe/Berlin', windows: [
    { days: ['mon'], fromHour: 9, toHour: 12, minHosts: 3 },
    { days: ['mon', 'tue', 'wed', 'thu', 'fri'], fromHour: 7, toHour: 18, minHosts: 2 },
    { days: ['sun'], fromHour: 0, toHour: 24, minHosts: 9 },
  ] } });
  assert.equal(minimumHosts(p, Date.UTC(2026, 6, 6, 5, 0)), 2); // Monday 07:00 summer time (UTC+2)
  assert.equal(minimumHosts(p, Date.UTC(2026, 6, 6, 4, 59)), 1); // Monday 06:59
  assert.equal(minimumHosts(p, Date.UTC(2026, 6, 6, 8, 0)), 3); // Monday 10:00, both windows
  assert.equal(minimumHosts(p, Date.UTC(2026, 10, 9, 17, 0)), 1); // Monday 18:00 winter time, window ended
  assert.equal(minimumHosts(p, Date.UTC(2026, 10, 15, 12, 0)), 4); // Sunday: 9, capped at maxHosts 4
  assert.equal(minimumHosts(params({ minHostsSchedule: { timeZone: 'UTC', windows: [{ days: ['thu'], fromHour: 10, toHour: 11, minHosts: 2 }] } }), T0), 2);
});

test('schedule minimum: the time zone names the config loader accepts beyond Intl.supportedValuesOf, as their old names', () => {
  // Monday 2026-07-06 06:00 UTC is 09:00 in Kyiv (summer time), 11:30 in Kolkata and 03:00 in Buenos Aires.
  const cases: [string[], number, number][] = [
    [['Europe/Kyiv', 'Europe/Kiev', 'europe/kyiv'], 9, Date.UTC(2026, 6, 6, 5, 59)],
    [['Asia/Kolkata', 'Asia/Calcutta'], 11, Date.UTC(2026, 6, 6, 5, 29)],
    [['America/Argentina/Buenos_Aires', 'America/Buenos_Aires'], 3, Date.UTC(2026, 6, 6, 5, 59)],
  ];
  for (const [zones, fromHour, before] of cases) {
    for (const timeZone of zones) {
      const p = params({ maxHosts: 4, minHostsSchedule: { timeZone, windows: [{ days: ['mon'], fromHour, toHour: fromHour + 1, minHosts: 2 }] } });
      assert.equal(minimumHosts(p, Date.UTC(2026, 6, 6, 6, 0)), 2, timeZone);
      assert.equal(minimumHosts(p, before), 1, timeZone);
    }
  }
});

test('maintenance window: local time with summer time, UTC, and the longest gap between windows over the week', () => {
  assert.equal(inMaintenanceWindow(nightly, NIGHT), true);
  assert.equal(inMaintenanceWindow(nightly, NIGHT + 2 * HOUR), false); // 05:00, the window ended
  assert.equal(inMaintenanceWindow(nightly, Date.UTC(2026, 6, 6, 0, 0)), true); // Monday 02:00 summer time (UTC+2)
  assert.equal(inMaintenanceWindow(nightly, Date.UTC(2026, 6, 5, 23, 59)), false); // Monday 01:59
  assert.equal(inMaintenanceWindow({ ...nightly, timeZone: 'UTC', windows: [{ days: ['thu'], fromHour: 10, toHour: 11 }] }, T0), true);
  assert.equal(maintenanceGapHours(nightly.windows), 21);
  assert.equal(maintenanceGapHours([{ days: ['mon'], fromHour: 0, toHour: 24 }]), 144);
  assert.equal(maintenanceGapHours([{ days: [...DAYS], fromHour: 0, toHour: 24 }]), 0);
  // Over midnight as two windows, and over the end of the week (Sunday into Monday) as a ring.
  assert.equal(maintenanceGapHours([{ days: ['tue'], fromHour: 22, toHour: 24 }, { days: ['wed'], fromHour: 0, toHour: 2 }]), 164);
  assert.equal(maintenanceGapHours([{ days: ['sun'], fromHour: 23, toHour: 24 }, { days: ['mon'], fromHour: 0, toHour: 1 }]), 166);
});

test('metrics of maintenance (rule 10d): HostAgeHours of the oldest serving host, OverdueHosts of the active generation past the next window', () => {
  // Overdue from 168 + 21 + 24 = 213 hours. g2-1 is older, but of another generation; the cordoned host is on its way out.
  const o = observe([aged('g1-1', 'a', [], 213), aged('g1-2', 'b', [], 212), aged('g2-1', 'a', [], 300), off('g2-2', 'b'),
    cordoned('g1-3', 'a', [], { drainSince: NIGHT - HOUR }, { launchedAt: NIGHT - 400 * HOUR })]);
  const m = metrics(decide(o, params({ maintenance: nightly }), NIGHT));
  assert.deepEqual([m.HostAgeHours, m.OverdueHosts], [300, 1]);
  const without = metrics(decide(o, params(), NIGHT));
  assert.equal('HostAgeHours' in without || 'OverdueHosts' in without, false, 'no maintenance block: neither metric');
  const unknown = metrics(decide(observe([active('g1-1', 'a')]), params({ maintenance: nightly }), NIGHT));
  assert.deepEqual(['HostAgeHours' in unknown, unknown.OverdueHosts], [false, 0], 'no first start known: no age, nothing overdue');
});
