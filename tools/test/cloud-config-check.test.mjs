// Tests for tools/cloud-config-check.mjs. Synthetic templates in a temp dir; cloud-init is a stand-in written here,
// so the logic around it is tested on every host. The real cloud-init runs in the CI job cloud-config.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IMAGE, mutant } from '../cloud-config-check.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOL = path.join(REPO, 'tools', 'cloud-config-check.mjs');
const temps = [];
after(() => temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-config-check-test-'));
  temps.push(d);
  return d;
};

const DOC = '#cloud-config\nwrite_files:\n  - path: /etc/ecs/ecs.config\n    content: "ECS_CLUSTER=x\\n"\n';
const gz64 = (text) => zlib.gzipSync(Buffer.from(text)).toString('base64');

/** A cdk.out with one launch template per user data value. */
function cdkOut(...userData) {
  const dir = tempDir();
  const Resources = Object.fromEntries(userData.map((u, i) => [`Lt${i}`, { Type: 'AWS::EC2::LaunchTemplate', Properties: { LaunchTemplateData: { UserData: u } } }]));
  fs.writeFileSync(path.join(dir, 'Stack.template.json'), JSON.stringify({ Resources }));
  return dir;
}

/** A stand-in for cloud-init: refuses a file with a misspelt key, or (accept-all) nothing. */
function fakeCloudInit(mode = 'strict') {
  const file = path.join(tempDir(), 'cloud-init');
  const body = mode === 'strict'
    ? "const t = require('fs').readFileSync(process.argv[4], 'utf8'); process.exit(/contnt:/.test(t) ? 1 : 0);"
    : 'process.exit(0);';
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return file;
}

const run = (dir, cloudInit = fakeCloudInit()) => spawnSync(process.execPath, [TOOL, '--cloud-init', cloudInit, dir], { encoding: 'utf8' });

describe('cloud-config-check', () => {
  test('a valid gzip cloud-config passes and its mutant is refused', () => {
    const r = run(cdkOut(gz64(DOC)));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Stack.template.json:Lt0: valid cloud-config, user data \d+ bytes/);
    assert.match(r.stdout, /a mutant with a misspelt key is refused/);
  });

  test('a broken cloud-config fails', () => {
    const r = run(cdkOut(gz64(mutant(DOC))));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Lt0: cloud-init schema exit 1/);
  });

  test('a checker that accepts everything fails: the check needs teeth', () => {
    const r = run(cdkOut(gz64(DOC)), fakeCloudInit('accept-all'));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /accepted a mutant with a misspelt key; the check has no teeth/);
  });

  test('user data above 16 KB fails, also when the document itself is valid', () => {
    const big = `${DOC}# ${'x'.repeat(17 * 1024)}\n`;
    const r = run(cdkOut(Buffer.from(big).toString('base64')));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /user data is \d+ bytes .*EC2 accepts 16384/);
  });

  test('user data that is not a literal, not #cloud-config, or no launch template at all fails', () => {
    assert.match(run(cdkOut({ 'Fn::Base64': 'x' })).stdout, /not a literal string/);
    assert.match(run(cdkOut(gz64('#!/bin/sh\necho hi\n'))).stdout, /not a #cloud-config document/);
    const empty = run(tempDir());
    assert.equal(empty.status, 1);
    assert.match(empty.stdout, /no launch template with user data/);
  });

  test('the CI job runs in the image the tool pins: Amazon Linux 2023 from ECR Public, by digest', () => {
    assert.match(IMAGE, /^public\.ecr\.aws\/amazonlinux\/amazonlinux:2023@sha256:[0-9a-f]{64}$/);
    const ci = fs.readFileSync(path.join(REPO, '.gitlab-ci.yml'), 'utf8');
    const job = ci.slice(ci.indexOf('\ncloud-config:'));
    assert.match(job, new RegExp(`\\n  image: ${IMAGE.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\n`));
  });
});
