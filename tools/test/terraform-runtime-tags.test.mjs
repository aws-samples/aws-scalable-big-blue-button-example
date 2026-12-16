// The tags the scaler writes on the slot groups at run time stay out of every Terraform plan, and
// only they. A plan that removed bbb:scaler:startedAt would reset the start time the scaler measures startTimeoutMin by.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = new URL('../..', import.meta.url).pathname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const tfFiles = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter((f) => f.endsWith('.tf')).map((f) => path.join(dir, f));

test('the provider ignores exactly the scaler\'s tag prefix', () => {
  const prefix = read('automation/src/observe.ts').match(/export const TAG_PREFIX = '([^']+)';/)?.[1];
  assert.equal(prefix, 'bbb:scaler:');
  const block = read('terraform/providers.tf').match(/\n {2}ignore_tags \{\n([\s\S]*?)\n {2}\}\n/)?.[1];
  assert.ok(block, 'terraform/providers.tf has no ignore_tags block in provider "aws"');
  assert.deepEqual(JSON.parse(block.match(/^ {4}key_prefixes\s*=\s*(\[.*\])$/m)?.[1] ?? 'null'), [prefix]);
  assert.doesNotMatch(block, /^ {4}keys\s*=/m, 'no single keys: a static tag would leave Terraform\'s hands');
});

test('no tag Terraform writes starts with that prefix (only the IAM condition names it)', () => {
  const hits = tfFiles('terraform/modules').flatMap((f) => read(f).split('\n').map((l, i) => [f, i + 1, l]))
    .filter(([, , l]) => l.includes('bbb:scaler:') && !l.includes('"aws:TagKeys"'));
  assert.deepEqual(hits, []);
});
