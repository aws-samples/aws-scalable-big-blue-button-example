// Tests for tools/licence-check.mjs. Every fixture is synthetic and built in a temp dir; no upstream text.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOL = path.join(REPO, 'tools', 'licence-check.mjs');
const LOCK = JSON.parse(fs.readFileSync(path.join(REPO, 'images.lock.json'), 'utf8'));
const SET = Object.keys(LOCK.hostImageSets)[0];
const REDIS = LOCK.hostImageSets[SET].images.redis.ref; // valkey/valkey:8.1-alpine@sha256:..., an image of a host image set
const REDIS_DIGEST = REDIS.split('@')[1];
const temps = [];
after(() => temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}

/** A git repository with our lock file and schema plus `files`, all committed to the index. */
function repo(files = {}, { gitignore = 'cdk/cdk.out/\n' } = {}) {
  const dir = tempDir('lc-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  write(dir, { '.gitignore': gitignore, ...files });
  for (const f of ['images.lock.json', 'images.lock.schema.json']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  execFileSync('git', ['add', '-A', '-f', '--', ...Object.keys(files).filter((f) => !f.startsWith('cdk/cdk.out/')), '.gitignore', 'images.lock.json', 'images.lock.schema.json'], { cwd: dir });
  return dir;
}

/** A synthetic upstream state, a plain directory. */
function upstream(files) {
  const dir = tempDir('lc-up-');
  write(dir, files);
  return dir;
}

function check(root, args = [], env = {}) {
  const r = spawnSync(process.execPath, [TOOL, '--root', root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout.trim().split('\n').filter(Boolean), err: r.stderr };
}

/** Runs with an empty synthetic upstream unless one is given, so no test needs the network. */
const offline = (root, args = [], up = upstream({ 'README.md': 'synthetic\n' })) => check(root, ['--upstream-dir', up, ...args]);

// Twelve lines of synthetic "upstream" code.
const UP_LINES = Array.from({ length: 12 }, (_, i) => `set_value("key_${i}", compute(${i} * 7))`);

describe('licence-check', () => {
  test('a clean repository passes with exit 0 and no finding', () => {
    const r = offline(repo({ 'README.md': 'The deployment installs Scalelite (AGPL-3.0) at deploy time.\n' }));
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.out, []);
  });

  describe('rule 1: licence heads', () => {
    test('SPDX LGPL/AGPL and the upstream copyright heads are found', () => {
      const r = offline(repo({
        'a.sh': '#!/bin/sh\n# SPDX-License-Identifier: LGPL-3.0-or-later\n',
        'b.rb': '# Copyright (c) 2018 BigBlueButton Inc. and by respective authors\n',
        'c/d.yml': 'x: 1\n# Copyright 2022 Blindside Networks Inc.\n',
        'e.ts': '// SPDX-License-Identifier: AGPL-3.0-only\n',
      }));
      assert.equal(r.code, 1);
      assert.deepEqual(r.out.map((l) => l.replace(/ "[^"]*"$/, '')).sort(), [
        'a.sh:2: rule 1: upstream licence head',
        'b.rb:1: rule 1: upstream licence head',
        'c/d.yml:2: rule 1: upstream licence head',
        'e.ts:1: rule 1: upstream licence head',
      ]);
    });

    test('our own SPDX, a plain mention and the allowlisted tool files pass', () => {
      const r = offline(repo({
        'a.ts': '// SPDX-License-Identifier: MIT-0\n',
        'README.md': 'Greenlight is LGPL-3.0; Scalelite comes from Blindside Networks.\n',
        'tools/licence-check.mjs': '// SPDX-License-Identifier: LGPL-3.0\n',
      }));
      assert.equal(r.code, 0, r.out.join('\n'));
    });
  });

  describe('rule 2: same file as upstream', () => {
    test('a copied file is found despite CRLF and trailing blanks', () => {
      const up = upstream({ 'mod/conf/app.conf': 'alpha = 1\nbeta = 2\n' });
      const r = offline(repo({ 'assets/app.conf': 'alpha = 1  \r\nbeta = 2\r\n\r\n' }), [], up);
      assert.equal(r.code, 1);
      assert.match(r.out.join('\n'), /^assets\/app\.conf:1: rule 2: same content as lc-up-\w+:mod\/conf\/app\.conf$/m);
    });

    test('a file that differs, and an empty file, pass', () => {
      const up = upstream({ 'app.conf': 'alpha = 1\nbeta = 2\n', 'empty.nginx': '' });
      const r = offline(repo({ 'app.conf': 'alpha = 1\nbeta = 3\n', 'off.nginx': '' }), [], up);
      assert.equal(r.code, 0, r.out.join('\n'));
    });
  });

  describe('rule 3: copied line sequences', () => {
    test('eight copied lines are found, despite other indentation, blank and brace-only lines between them', () => {
      const up = upstream({ 'src/up.rb': UP_LINES.join('\n') + '\n' });
      const copied = ['// ours', 'const a = 1;', '', ...UP_LINES.slice(2, 6).map((l) => `    ${l}`), '}', '', ...UP_LINES.slice(6, 10), 'end_of_ours()'];
      const r = offline(repo({ 'lib/ours.ts': copied.join('\n') + '\n' }), [], up);
      assert.equal(r.code, 1);
      assert.deepEqual(r.out, [`lib/ours.ts:4: rule 3: 8 lines as in ${path.basename(up)}:src/up.rb:3`]);
    });

    test('seven copied lines, and a copied npm lock file record, pass', () => {
      const up = upstream({ 'src/up.rb': UP_LINES.join('\n') + '\n', 'package-lock.json': UP_LINES.join('\n') + '\n// end\n' });
      const r = offline(repo({
        'lib/ours.ts': ['// ours', ...UP_LINES.slice(0, 7), 'other()'].join('\n') + '\n',
        'cdk/package-lock.json': ['{', ...UP_LINES, '}'].join('\n') + '\n',
      }), [], up);
      assert.equal(r.code, 0, r.out.join('\n'));
    });
  });

  describe('rule 4: image references', () => {
    const taskDef = (image) => ({
      Resources: { Task: { Type: 'AWS::ECS::TaskDefinition', Properties: { ContainerDefinitions: [{ Name: 'redis', Image: image }] } } },
    });
    const mirror = { 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.eu-central-1.', { Ref: 'AWS::URLSuffix' }, `/docker-hub/library/${REDIS.replace(/:[^@]+@/, '@')}`]] };

    test('pinned references from images.lock.json pass, also through a mirror prefix', () => {
      const r = offline(repo({
        'cdk/cdk.out/A.template.json': taskDef(REDIS),
        'cdk/cdk.out/B.template.json': taskDef(mirror),
        'terraform/main.tf': `locals {\n  c = jsonencode([{ name = "redis", image = "${REDIS}" }])\n  d = { image = local.images["redis"] }\n}\n`,
      }));
      assert.equal(r.code, 0, r.out.join('\n'));
      assert.match(r.err, /rule 4 read 2 templates in cdk\/cdk\.out/);
    });

    test('a tag, an unknown digest and a borrowed digest are found in templates, Terraform and task definitions', () => {
      const other = 'sha256:' + 'a'.repeat(64);
      const root = repo({
        'cdk/cdk.out/A.template.json': taskDef('redis:8.10-alpine'),
        'cdk/cdk.out/B.template.json': taskDef(`redis:8.10-alpine@${other}`),
        'cdk/cdk.out/C.template.json': taskDef(`postgres:16-alpine@${REDIS_DIGEST}`),
        'terraform/main.tf': 'locals {\n  c = jsonencode([{\n    image = "redis:8.10-alpine"\n  }])\n}\n',
      });
      write(root, {
        'fixtures/taskdef.json': { family: 'bbb', containerDefinitions: [{ name: 'x', image: 'alangecker/bbb-docker-web:v4.0.2' }] },
        'fixtures/plan.json': { resource_changes: [{ change: { after: { container_definitions: JSON.stringify([{ image: 'redis:latest' }]) } } }] },
      });
      const r = offline(root, [path.join(root, 'fixtures/taskdef.json'), path.join(root, 'fixtures/plan.json')]);
      assert.equal(r.code, 1);
      const out = r.out.map((l) => l.replace(root + '/', ''));
      for (const want of [
        /^cdk\/cdk\.out\/A\.template\.json:\d+: rule 4: image redis:8\.10-alpine is not pinned/,
        /^cdk\/cdk\.out\/B\.template\.json:\d+: rule 4: .* digest that is not in images\.lock\.json/,
        new RegExp(`^cdk/cdk\\.out/C\\.template\\.json:\\d+: rule 4: .* uses the digest of ${REDIS.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} under another name`),
        /^terraform\/main\.tf:3: rule 4: image redis:8\.10-alpine is not pinned/,
        /^fixtures\/taskdef\.json:\d+: rule 4: image alangecker\/bbb-docker-web:v4\.0\.2 is not pinned/,
        /^fixtures\/plan\.json:\d+: rule 4: image redis:latest is not pinned/,
      ]) assert.ok(out.some((l) => want.test(l)), `${want} not in\n${out.join('\n')}`);
      assert.equal(out.length, 6, out.join('\n'));
    });

    test('an image the CDK app builds passes only while every Dockerfile pins its base image', () => {
      const asset = { 'Fn::Sub': `\${AWS::AccountId}.dkr.ecr.eu-central-1.\${AWS::URLSuffix}/cdk-hnb659fds-container-assets-\${AWS::AccountId}-eu-central-1:${'b'.repeat(64)}` };
      const pinned = `FROM mcr.microsoft.com/playwright:v1.65.1-noble@sha256:${'c'.repeat(64)}\nRUN true\n`;
      assert.equal(offline(repo({ 'cdk/cdk.out/A.template.json': taskDef(asset), 'loadtest/Dockerfile': pinned })).code, 0);
      const r = offline(repo({ 'cdk/cdk.out/A.template.json': taskDef(asset), 'loadtest/Dockerfile': 'RUN true\nFROM --platform=linux/amd64 node:24\n' }));
      assert.equal(r.code, 1);
      assert.match(r.out.join('\n'), /loadtest\/Dockerfile:2: rule 4: base image node:24 is not pinned by @sha256: digest/);
    });

    test('an images.lock.json that breaks its schema is a finding, in images and in a host image set', () => {
      const root = repo();
      const lock = structuredClone(LOCK);
      lock.images.coturn.ref = 'coturn/coturn:4.18.0-alpine';
      lock.hostImageSets[SET].images.redis.ref = 'redis:8.10-alpine';
      write(root, { 'images.lock.json': lock });
      const r = offline(root);
      assert.equal(r.code, 1);
      assert.match(r.out.join('\n'), /^images\.lock\.json:1: rule 4: does not match images\.lock\.schema\.json: \/images\/coturn\/ref /m);
      assert.match(r.out.join('\n'), new RegExp(`^images\\.lock\\.json:1: rule 4: does not match images\\.lock\\.schema\\.json: /hostImageSets/${SET.replace(/\./g, '\\.')}/images/redis/ref `, 'm'));
    });

    // The digests of every host image set count, those of no set do not.
    test('a digest of a second host image set passes; without that set it is a finding', () => {
      const other = `alangecker/bbb-docker-web:v4.0.3@sha256:${'b'.repeat(64)}`;
      const lock = structuredClone(LOCK);
      lock.hostImageSets['bbb-v4.0.3'] = structuredClone(LOCK.hostImageSets[SET]);
      lock.hostImageSets['bbb-v4.0.3'].images['bbb-web'].ref = other;
      const files = { 'cdk/cdk.out/A.template.json': taskDef(other), 'cdk/cdk.out/B.template.json': taskDef(REDIS) };
      const root = repo(files);
      write(root, { 'images.lock.json': lock });
      assert.equal(offline(root).code, 0, offline(root).out.join('\n'));
      const r = offline(repo(files));
      assert.equal(r.code, 1);
      assert.deepEqual(r.out.map((l) => l.replace(/:\d+:/, ':N:')), [`cdk/cdk.out/A.template.json:N: rule 4: image ${other} has a digest that is not in images.lock.json`]);
    });

    test('a host image set that names an upstream state UPSTREAM does not pin is a finding of rules 2 and 3', () => {
      const root = repo();
      const lock = structuredClone(LOCK);
      lock.hostImageSets[SET].upstream = 'bigbluebutton/docker@0000000';
      write(root, { 'images.lock.json': lock });
      const r = offline(root);
      assert.equal(r.code, 1);
      assert.deepEqual(r.out, [`images.lock.json:1: rule 2/3: host image set ${SET} names the upstream state bigbluebutton/docker@0000000, which UPSTREAM in tools/licence-check.mjs does not pin`]);
    });
  });

  describe('rule 5: what is never committed', () => {
    test('submodules, synth output, copied repos and Terraform state are found', () => {
      const files = ['.gitmodules', 'cdk/cdk.out/x.template.json', 'repos/bigbluebutton/README', 'terraform/.terraform/lock',
        'terraform/terraform.tfstate.backup', 'terraform/x.tfplan', 'terraform/sandbox.s3.tfbackend'];
      const root = repo(Object.fromEntries(files.map((f) => [f, 'x\n'])));
      execFileSync('git', ['add', '-f', 'cdk/cdk.out/x.template.json'], { cwd: root });
      const r = offline(root);
      assert.equal(r.code, 1);
      const hits = r.out.filter((l) => / rule 5: /.test(l)).map((l) => l.split(':')[0]).sort();
      assert.deepEqual(hits, [...files].sort());
    });

    test('an ignored synth output and similar names pass', () => {
      const root = repo({ 'docs/repos.md': 'x\n', 'terraform/main.tf': '# x\n', 'terraform/sandbox.s3.tfbackend.example': 'x\n' });
      write(root, { 'cdk/cdk.out/manifest.json': '{}' });
      const r = offline(root);
      assert.equal(r.code, 0, r.out.join('\n'));
    });
  });

  describe('rule 6: copies of the single upstream files', () => {
    // A synthetic hook stands in for Scalelite's: the fixture's lock pins its SHA-256.
    const HOOK = "puts('synthetic post-publish hook')\n";
    const pinned = createHash('sha256').update(HOOK).digest('hex');
    const withPin = (files) => {
      const root = repo(files);
      const lock = JSON.parse(fs.readFileSync(path.join(root, 'images.lock.json'), 'utf8'));
      lock.files['scalelite-post-publish'].sha256 = pinned;
      fs.writeFileSync(path.join(root, 'images.lock.json'), JSON.stringify(lock, null, 2));
      return root;
    };
    const userData = (content) => zlib.gzipSync(Buffer.from(`#cloud-config\nwrite_files:\n  - path: /etc/bbb/caddy/Caddyfile\n    permissions: "0644"\n    content: "x"\n  - path: /etc/bbb/recordings/scalelite_post_publish.rb\n    permissions: "0644"\n    content: ${JSON.stringify(content)}\n`)).toString('base64');
    const worker = (value, sha = pinned) => ({ ContainerDefinitions: [{ Name: 'worker', Image: REDIS, Environment: [{ Name: 'SCALELITE_POST_PUBLISH', Value: value }, { Name: 'SCALELITE_POST_PUBLISH_SHA256', Value: sha }] }] });
    const template = (props) => ({ Resources: { T: { Type: 'AWS::ECS::TaskDefinition', Properties: props }, L: { Type: 'AWS::EC2::LaunchTemplate', Properties: { LaunchTemplateData: { UserData: userData(HOOK) } } } } });

    test('the pinned hook in the user data and in the worker\'s environment passes, and both are counted', () => {
      const r = offline(withPin({ 'cdk/cdk.out/A.template.json': template(worker(HOOK)) }));
      assert.equal(r.code, 0, r.out.join('\n'));
      assert.match(r.err, /rule 6 checked 2 copies/);
    });

    test('a changed hook in either path, or a wrong SHA-256 beside it, is a finding; so in a plan JSON', () => {
      const plan = { resource_changes: [{ change: { after: { container_definitions: JSON.stringify([{ name: 'worker', image: REDIS, environment: [{ name: 'SCALELITE_POST_PUBLISH', value: `${HOOK}x` }, { name: 'SCALELITE_POST_PUBLISH_SHA256', value: pinned }] }]), user_data: userData(`${HOOK}# changed\n`) } } }] };
      const root = withPin({ 'cdk/cdk.out/A.template.json': template(worker(`${HOOK}system('id')\n`)), 'cdk/cdk.out/B.template.json': template(worker(HOOK, '0'.repeat(64))), 'fixtures/plan.json': plan });
      const r = offline(root, [path.join(root, 'fixtures/plan.json')]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.out.map((l) => l.replace(`${root}/`, '').replace(/ \(SHA-256 [0-9a-f]+\)| [0-9a-f]{64}$/, '')).sort(), [
        'cdk/cdk.out/A.template.json:1: rule 6: scalelite-post-publish in a container environment (SCALELITE_POST_PUBLISH) is not the file images.lock.json pins',
        'cdk/cdk.out/B.template.json:1: rule 6: SCALELITE_POST_PUBLISH_SHA256 beside it is not the pinned SHA-256',
        'fixtures/plan.json:1: rule 6: scalelite-post-publish in a container environment (SCALELITE_POST_PUBLISH) is not the file images.lock.json pins',
        'fixtures/plan.json:1: rule 6: scalelite-post-publish in the user data at /etc/bbb/recordings/scalelite_post_publish.rb is not the file images.lock.json pins',
      ]);
    });
  });

  describe('fetching upstream', () => {
    // An unreachable proxy stands in for a host without network.
    const noNet = { HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', NO_PROXY: '', no_proxy: '' };

    test('without network rules 2 and 3 are skipped and say so; the temp dir is removed', () => {
      const tmp = tempDir('lc-tmp-');
      const r = check(repo(), [], { ...noNet, TMPDIR: tmp });
      assert.equal(r.code, 0, r.out.join('\n'));
      assert.match(r.err, /rule 2\/3 skipped: no network/);
      assert.deepEqual(fs.readdirSync(tmp), []);
    });

    test('--require-upstream turns a failed fetch into a finding', () => {
      const r = check(repo(), ['--require-upstream'], noNet);
      assert.equal(r.code, 1);
      assert.match(r.out.join('\n'), /^-:0: rule 2\/3: upstream states not fetched \(--require-upstream\)/);
    });
  });

  test('UPSTREAM pins the compose state every host image set of images.lock.json names', async () => {
    const { UPSTREAM } = await import(TOOL);
    const sets = Object.entries(LOCK.hostImageSets);
    assert.ok(sets.length > 0);
    for (const [name, set] of sets) assert.ok(UPSTREAM.some((u) => u.name === set.upstream), `${name}: ${set.upstream} is not in UPSTREAM`);
  });

  test('usage errors exit 2', () => {
    assert.equal(check(repo(), ['--nosuch']).code, 2);
    assert.equal(check(repo(), ['--upstream-dir']).code, 2);
    assert.equal(check(tempDir('lc-nogit-')).code, 2);
  });
});
