// tools/time-zones.mjs: the time zone list Terraform checks against is the CDK loader's rule.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { accepted, FILE, render, timeZones } from '../time-zones.mjs';

test('every name Node.js accepts, aliases included, and nothing it refuses', () => {
  const names = timeZones();
  for (const z of Intl.supportedValuesOf('timeZone')) assert.ok(names.includes(z), z);
  for (const z of ['UTC', 'Europe/Kyiv', 'Europe/Kiev', 'Asia/Kolkata', 'Asia/Calcutta', 'America/Argentina/Buenos_Aires', 'Etc/GMT-14', 'US/Pacific']) assert.ok(names.includes(z), z);
  assert.ok(names.length > Intl.supportedValuesOf('timeZone').length + 150, `${names.length} names`);
  assert.deepEqual(names.filter((z) => !accepted(z)), []);
  for (const z of ['Factory', 'Etc/Unknown', 'Mars/Olympus_Mons']) assert.ok(!names.includes(z), z);
  assert.deepEqual(names, [...names].sort());
});

test('--check passes on the committed list', () => {
  assert.equal(fs.readFileSync(FILE, 'utf8'), render(timeZones()));
  assert.doesNotThrow(() => execFileSync(process.execPath, ['tools/time-zones.mjs', '--check'], { cwd: new URL('../..', import.meta.url), stdio: 'pipe' }));
});
