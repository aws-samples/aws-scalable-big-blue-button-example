// Landing E07, eks-design.md 16.3 ("Dringend, nur EKS"): with urgentAgeHours (platform eks only), a node at least that
// old is aged outside a maintenance window too; without it (platform ecs) nothing changes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide } from '../src/decide.ts';
import type { MaintenanceConfig } from '../src/scaler-types.ts';
import { active, HOUR, meeting, observe, off, params, steps, T0 } from './scaler-world.ts';

// T0 is Thursday 11:00 Berlin; the window is Sunday 03:00 to 04:00, so T0 is outside it.
const sunday: MaintenanceConfig = { timeZone: 'Europe/Berlin', windows: [{ days: ['sun'], fromHour: 3, toHour: 4 }], hostMaxAgeHours: 168 };
const old = (slot: string, az: 'a' | 'b', hours: number) => active(slot, az, [meeting(`m-${slot}`, 5)], { launchedAt: T0 - hours * HOUR });

test('urgentAgeHours: a node that old is cordoned outside a window when one host less leaves enough seats; its meeting stays', () => {
  const world = observe([old('g1-1', 'a', 421), active('g1-2', 'b', [], { launchedAt: T0 - 2 * HOUR }), off('g1-3', 'a')]);
  const p = params({ minHosts: 1, maxHosts: 3, maintenance: sunday, urgentAgeHours: 420 });
  assert.deepEqual(steps(decide(world, p, T0)).filter((a) => a.kind !== 'Tag' && a.kind !== 'SetMarks'), [{ kind: 'Cordon', slot: 'g1-1' }]);
});

test('urgentAgeHours: a younger node, or the same node without urgentAgeHours (platform ecs), stays outside the window', () => {
  const world = (hours: number) => observe([old('g1-1', 'a', hours), active('g1-2', 'b', [], { launchedAt: T0 - 2 * HOUR }), off('g1-3', 'a')]);
  const kinds = (p: ReturnType<typeof params>, hours: number) => steps(decide(world(hours), p, T0)).map((a) => a.kind).filter((k) => k !== 'Tag' && k !== 'SetMarks');
  assert.deepEqual(kinds(params({ minHosts: 1, maxHosts: 3, maintenance: sunday, urgentAgeHours: 420 }), 419), []);
  assert.deepEqual(kinds(params({ minHosts: 1, maxHosts: 3, maintenance: sunday }), 500), []);
});

test('urgentAgeHours: an old node alone, no surplus without it: a replacement starts in a free slot first (10a)', () => {
  const world = observe([old('g1-1', 'a', 430), off('g1-2', 'b'), off('g1-3', 'a')]);
  const p = params({ minHosts: 1, maxHosts: 3, maintenance: sunday, urgentAgeHours: 420 });
  assert.deepEqual(steps(decide(world, p, T0)).filter((a) => a.kind === 'SetDesired'), [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }]);
});
