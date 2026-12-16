// config/schema.json (block scaler) and ScalerConfig cannot drift apart: the compiler holds ScalerConfig and
// SCALER_CONFIG_SHAPE equal (scaler-types.ts), and this test holds SCALER_CONFIG_SHAPE and the schema equal.
// The Terraform version reads the same schema.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { decide } from '../src/decide.ts';
import { MAINTENANCE_OPTIONAL, MAINTENANCE_SHAPE, SCALER_CONFIG_SHAPE, scalerParams } from '../src/scaler-types.ts';
import { active, HOUR, meeting, MIN, observe, off, T0 } from './scaler-world.ts';

const config = path.join(import.meta.dirname, '..', '..', 'config');
const schema = JSON.parse(fs.readFileSync(path.join(config, 'schema.json'), 'utf8'));
const example = JSON.parse(fs.readFileSync(path.join(config, 'example.json'), 'utf8'));

/** Walks a schema node and a shape node together; returns every difference as "path: what". */
function compare(node: any, shape: any, at: string, optional: readonly string[] = []): string[] {
  const out: string[] = [];
  if (typeof node.description !== 'string' || node.description === '') out.push(`${at}: no description`);
  if (typeof shape === 'string') {
    if (node.type !== shape) out.push(`${at}: schema type ${node.type}, ScalerConfig ${shape}`);
  } else if ('enum' in shape) {
    if (JSON.stringify(node.enum) !== JSON.stringify(shape.enum)) out.push(`${at}: schema enum ${JSON.stringify(node.enum)}, ScalerConfig ${JSON.stringify(shape.enum)}`);
  } else if ('items' in shape) {
    if (node.type !== 'array') out.push(`${at}: schema type ${node.type}, ScalerConfig array`);
    else out.push(...compare(node.items, shape.items, `${at}[]`));
  } else {
    if (node.type !== 'object' || node.additionalProperties !== false) out.push(`${at}: not a closed object`);
    const fields = Object.keys(shape).sort();
    const properties = Object.keys(node.properties ?? {}).sort();
    for (const f of fields) if (!properties.includes(f)) out.push(`${at}.${f}: in ScalerConfig, not in the schema`);
    for (const f of properties) if (!fields.includes(f)) out.push(`${at}.${f}: in the schema, not in ScalerConfig`);
    const required = fields.filter((f) => !optional.includes(f));
    if (JSON.stringify([...(node.required ?? [])].sort()) !== JSON.stringify(required)) out.push(`${at}: required ${JSON.stringify(node.required)}, ScalerConfig ${JSON.stringify(required)}`);
    for (const f of fields.filter((x) => properties.includes(x))) out.push(...compare(node.properties[f], shape[f], `${at}.${f}`));
  }
  return out;
}

/** The value has the shape's types (integers as integers), field for field. */
function conforms(value: any, shape: any, at: string): string[] {
  if (shape === 'integer') return Number.isInteger(value) ? [] : [`${at}: ${JSON.stringify(value)} is not an integer`];
  if (shape === 'string') return typeof value === 'string' ? [] : [`${at}: not a string`];
  if ('enum' in shape) return shape.enum.includes(value) ? [] : [`${at}: ${JSON.stringify(value)} not one of ${shape.enum}`];
  if ('items' in shape) return Array.isArray(value) ? value.flatMap((v, i) => conforms(v, shape.items, `${at}[${i}]`)) : [`${at}: not an array`];
  return [
    ...Object.keys(value).filter((k) => !(k in shape)).map((k) => `${at}.${k}: unknown`),
    ...Object.keys(shape).flatMap((k) => (k in value ? conforms(value[k], shape[k], `${at}.${k}`) : [`${at}.${k}: missing`])),
  ];
}

test('the scaler block of config/schema.json and ScalerConfig have the same fields, types, enums and required list', () => {
  assert.ok(schema.required.includes('scaler'));
  assert.deepEqual(compare(schema.properties.scaler, SCALER_CONFIG_SHAPE, 'scaler'), []);
});

// owner-order: 2026-11-18 (O-9, O-10): one maintenance block, optional, with the proposed values in the example.
test('the maintenance block of config/schema.json and MaintenanceConfig agree; it is optional; the example carries 168 hours and 02:00 to 05:00 every day', () => {
  assert.ok(!schema.required.includes('maintenance'));
  assert.deepEqual(compare(schema.properties.maintenance, MAINTENANCE_SHAPE, 'maintenance', MAINTENANCE_OPTIONAL), []);
  assert.deepEqual(conforms(example.maintenance, MAINTENANCE_SHAPE, 'maintenance'), []);
  const { chatMessage, ...when } = example.maintenance;
  assert.deepEqual(when, { timeZone: 'Europe/Berlin', windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], fromHour: 2, toHour: 5 }], hostMaxAgeHours: 168 });
  // M02 (O-11): the chat text in German and English; it fits sendChatMessage's 500 characters and matches the schema.
  assert.match(chatMessage, /Wartungshinweis: .* - Maintenance notice: /);
  assert.ok(chatMessage.length <= 400 && new RegExp(schema.properties.maintenance.properties.chatMessage.pattern).test(chatMessage));
  assert.deepEqual(scalerParams(example.bbb, example.scaler, example.maintenance).maintenance, example.maintenance);
  assert.equal('maintenance' in scalerParams(example.bbb, example.scaler), false);
});

test('the comparison itself notices a drift in either direction', () => {
  const drifted = structuredClone(schema.properties.scaler);
  delete drifted.properties.quietMin;
  drifted.properties.extra = { description: 'x', type: 'integer' };
  drifted.properties.minHostsSchedule.properties.windows.items.properties.days.items.enum.pop();
  drifted.properties.seatsPerHost.type = 'number';
  assert.deepEqual(compare(drifted, SCALER_CONFIG_SHAPE, 'scaler'), [
    'scaler.quietMin: in ScalerConfig, not in the schema',
    'scaler.extra: in the schema, not in ScalerConfig',
    'scaler.minHostsSchedule.windows[].days[]: schema enum ["mon","tue","wed","thu","fri","sat"], ScalerConfig ["mon","tue","wed","thu","fri","sat","sun"]',
    'scaler.seatsPerHost: schema type number, ScalerConfig integer',
  ]);
});

test('config/example.json carries the seatsPerHost of load test S1-01c and the proposed other scaler values, and decide() runs on them', () => {
  assert.deepEqual(conforms(example.scaler, SCALER_CONFIG_SHAPE, 'scaler'), []);
  assert.deepEqual(
    [example.scaler.seatsPerHost, example.scaler.scaleInHoldMin, example.scaler.quietMin, example.scaler.startTimeoutMin, example.scaler.drainNotifyHours],
    [100, 15, 10, 20, 12],
  );
  // The schema names the example's value, its host type and what load test S1-01c found (landing S1-01d).
  const why = schema.properties.scaler.properties.seatsPerHost.description;
  for (const mark of [`${example.scaler.seatsPerHost} on ${example.bbb.instanceType} from load test S1-01c`, 'PostgreSQL', 'lecture of 50', '105 and 150', 'by a linear estimate, 70']) {
    assert.ok(why.includes(mark), `the seatsPerHost description lacks "${mark}"`);
  }
  const p = scalerParams(example.bbb, example.scaler);
  assert.deepEqual([p.generation, p.minHosts, p.maxHosts], [example.bbb.generation, example.bbb.minHosts, example.bbb.maxHosts]);
  // Thursday 11:00 Berlin is inside the example's office-hours window (minimum 2): one host on, so one more starts.
  const actions = decide(observe([active('g1-1', 'a'), { slot: 'g1-2', az: 'eu-central-1b', desired: 0, warm: false, targetHealthy: false, anyTargetHealthy: false, tags: {} }]), p, T0);
  assert.deepEqual(actions.filter((a) => a.kind === 'SetDesired'), [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }]);
});

test('the example\'s seatsPerHost decides a start: 45 participants on one host, seen short twice, start a second with 100 seats, none with 120', () => {
  const p = scalerParams(example.bbb, example.scaler);
  // Saturday 11:00 Berlin: outside the office-hours window, so the minimum is bbb.minHosts (1) and only the seats count.
  const saturday = T0 + 2 * 24 * HOUR;
  const o = observe([active('g1-1', 'a', [meeting('m', 45)]), off('g1-2', 'b'), off('g1-3', 'a')], { marks: { shortSince: saturday - MIN } });
  const starts = (q: typeof p) => decide(o, q, saturday).filter((a) => a.kind === 'SetDesired');
  // 100 - 45 = 55 free, under reserveSeats 60: 5 seats missing, one host.
  assert.deepEqual(starts(p), [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }]);
  // 120 - 45 = 75 free: not short.
  assert.deepEqual(starts({ ...p, seatsPerHost: 120 }), []);
});
