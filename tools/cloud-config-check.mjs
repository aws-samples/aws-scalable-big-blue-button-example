#!/usr/bin/env node
// Cloud-config check: every cloud-config the CDK app writes into a
// launch template must pass `cloud-init schema` of the cloud-init that Amazon Linux 2023 ships (22.2.2).
//
//   node tools/cloud-config-check.mjs [--docker] [--cloud-init <command>] [<cdk.out dir>]
//
// Reads the AWS::EC2::LaunchTemplate resources of <cdk.out dir>/*.template.json (default cdk/cdk.out), decodes their
// user data (base64, gzip), checks its size against the 16 KB EC2 allows and runs `cloud-init schema --config-file`
// on each. A mutant of the first one (one key misspelt) must fail the same check, so a checker that accepts
// everything cannot pass. Without options cloud-init runs from PATH (the CI job runs in the Amazon Linux 2023 image);
// --docker starts that image here, installs cloud-init with dnf once and runs each check with `docker exec`.
// Output: one line per checked file, findings as `<file>: <what>`. Exit: 0 clean, 1 findings, 2 usage.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

/** The image of the CI job (.gitlab-ci.yml, job cloud-config) and of --docker: ECR Public, by digest, never Docker Hub. */
export const IMAGE = 'public.ecr.aws/amazonlinux/amazonlinux:2023@sha256:3f09d02367148ef8086b8dc7ce098d16b21da58bbfe1e1167da25a17df8f0e51';
/** EC2 accepts at most 16 KB of user data. */
export const USER_DATA_LIMIT = 16 * 1024;
const GZIP = Buffer.from([0x1f, 0x8b]);

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { docker: false, cloudInit: 'cloud-init', dir: path.join('cdk', 'cdk.out') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--docker') opts.docker = true;
    else if (a === '--cloud-init') {
      if (i + 1 >= argv.length) throw new UsageError('--cloud-init needs a value');
      opts.cloudInit = argv[++i];
    } else if (a === '-h' || a === '--help') throw new UsageError('');
    else if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
    else opts.dir = a;
  }
  return opts;
}

/** The cloud-configs of the launch templates in `dir`, each with its size, or findings. */
export function extract(dir, finding) {
  const out = [];
  const templates = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.template.json')).sort() : [];
  for (const file of templates) {
    const resources = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).Resources ?? {};
    for (const [id, r] of Object.entries(resources)) {
      if (r.Type !== 'AWS::EC2::LaunchTemplate') continue;
      const name = `${file}:${id}`;
      const encoded = r.Properties?.LaunchTemplateData?.UserData;
      if (encoded === undefined) continue;
      if (typeof encoded !== 'string') {
        finding(name, 'user data is not a literal string, so it cannot be checked before deploy');
        continue;
      }
      const raw = Buffer.from(encoded, 'base64');
      if (raw.length > USER_DATA_LIMIT || encoded.length > USER_DATA_LIMIT) {
        finding(name, `user data is ${raw.length} bytes (${encoded.length} in base64); EC2 accepts ${USER_DATA_LIMIT}`);
      }
      let text;
      try {
        text = (raw.subarray(0, 2).equals(GZIP) ? zlib.gunzipSync(raw) : raw).toString('utf8');
      } catch (e) {
        finding(name, `user data does not unpack: ${e.message}`);
        continue;
      }
      if (!text.startsWith('#cloud-config\n')) {
        finding(name, 'user data is not a #cloud-config document');
        continue;
      }
      out.push({ name, text, raw: raw.length, encoded: encoded.length });
    }
  }
  return out;
}

/** The same document with the first `content:` key misspelt: cloud-init schema must refuse it. */
export function mutant(text) {
  const changed = text.replace(/^(\s+)content:/m, '$1contnt:');
  if (changed === text) throw new Error('no content key to misspell');
  return changed;
}

/** Runs `cloud-init schema` on files in `local` (a temp dir); returns a function file -> exit status. */
function runner(opts, local) {
  if (!opts.docker) {
    return (file) => spawnSync(opts.cloudInit, ['schema', '--config-file', path.join(local, file)], { encoding: 'utf8' });
  }
  const name = `cloud-config-check-${process.pid}`;
  execFileSync('docker', ['run', '-d', '--rm', '--name', name, '-v', `${local}:/in:ro`, IMAGE, 'sleep', '1800'], { stdio: ['ignore', 'ignore', 'inherit'] });
  process.on('exit', () => spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' }));
  execFileSync('docker', ['exec', name, 'dnf', 'install', '-y', '-q', 'cloud-init'], { stdio: ['ignore', 'ignore', 'inherit'] });
  return (file) => spawnSync('docker', ['exec', name, 'cloud-init', 'schema', '--config-file', `/in/${file}`], { encoding: 'utf8' });
}

export function run(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    if (e.message) console.error(`cloud-config-check: ${e.message}`);
    console.error('usage: node tools/cloud-config-check.mjs [--docker] [--cloud-init <command>] [<cdk.out dir>]');
    return 2;
  }
  const findings = [];
  const finding = (name, what) => findings.push(`${name}: ${what}`);
  const docs = extract(opts.dir, finding);
  if (docs.length === 0) finding(opts.dir, 'no launch template with user data (run cdk synth first)');
  if (docs.length > 0) {
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-config-check-'));
    try {
      docs.forEach((d, i) => fs.writeFileSync(path.join(local, `${i}.yaml`), d.text));
      let teeth = true;
      try {
        fs.writeFileSync(path.join(local, 'mutant.yaml'), mutant(docs[0].text));
      } catch (e) {
        teeth = false;
        finding(docs[0].name, `cannot build a mutant: ${e.message}`);
      }
      const check = runner(opts, local);
      docs.forEach((d, i) => {
        const r = check(`${i}.yaml`);
        if (r.status === 0) console.log(`${d.name}: valid cloud-config, user data ${d.raw} bytes (${d.encoded} in base64, ${Math.round((100 * d.encoded) / USER_DATA_LIMIT)} % of ${USER_DATA_LIMIT})`);
        else finding(d.name, `cloud-init schema exit ${r.status}: ${`${r.stdout ?? ''}${r.stderr ?? ''}${r.error ?? ''}`.trim()}`);
      });
      if (teeth) {
        const m = check('mutant.yaml');
        if (m.error) finding(docs[0].name, `cloud-init did not run: ${m.error.message}`);
        else if (m.status === 0) finding(docs[0].name, 'cloud-init schema accepted a mutant with a misspelt key; the check has no teeth');
        else console.log(`${docs[0].name}: a mutant with a misspelt key is refused (exit ${m.status})`);
      }
    } finally {
      fs.rmSync(local, { recursive: true, force: true });
    }
  }
  for (const f of findings) console.log(f);
  console.error(`cloud-config-check: ${docs.length} cloud-config(s), ${findings.length} finding(s)`);
  return findings.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = run(process.argv.slice(2));
