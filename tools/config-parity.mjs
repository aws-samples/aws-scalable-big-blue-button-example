#!/usr/bin/env node
// Config parity: the CDK loader (cdk/lib/config.ts) and the Terraform checks
// (terraform/modules/config) must accept and refuse the same configurations.
//
//   node tools/config-parity.mjs        (after `npm ci` in cdk/; terraform 1.17 on PATH or in $TERRAFORM)
//
// Cases: config/example.json and config/valid/*.json, which both must accept; and the cases of
// config/invalid/expected.json, which both must refuse with a message containing the expected text. A case without a
// file there (schema, missing) tests what the loaders refuse before they read a file; every other file in
// config/invalid/ needs its case. The valid files are checked against the generations of the fixture
// config/valid/generations.lock.json (it has a g2), every other case against the repository's generations.lock.json. Terraform runs offline: `terraform console` in the config module, which has no
// provider, so nothing is downloaded and no AWS endpoint is called.
// Besides: terraform/modules/config/time-zones.json equals what tools/time-zones.mjs gives on this Node.js;
// terraform/tests/config.tftest.hcl has a run for every refused file; terraform/main.tf orders the seven modules
// as DEPENDS_ON in cdk/lib/app.ts; the keys Terraform requires of images.lock.json are HOST_IMAGE_KEYS (each host
// image set) and SHARED_IMAGE_KEYS (images) of cdk/lib/upstream-image.ts, both accept the committed lock,
// and both refuse the broken locks of LOCK_CASES below with the same problems, word for word.
// The same for eks.lock.json (landing E02): EKS_ADDONS of cdk/lib/eks-cluster-stack.ts and local.eks_addon_names, the
// committed lock, and the broken locks of EKS_LOCK_CASES. local.eks_not_built is EKS_NOT_BUILT of cdk/lib/config.ts,
// word for word (landing E09b).
// On every accepted file, recordingAnywhere() and local.recording_anywhere give the same value.
// And recordingServices() and local.recording_services.
// Output: one line per mismatch on stdout, a summary on stderr. Exit: 0 parity, 1 mismatch.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FILE as TIME_ZONES_FILE, render as renderTimeZones, timeZones } from './time-zones.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config');
const MODULE = path.join(ROOT, 'terraform', 'modules', 'config');
const TERRAFORM = process.env.TERRAFORM || 'terraform';
const run = promisify(execFile);

const tsx = createRequire(path.join(ROOT, 'cdk', 'package.json'))('tsx/cjs/api');
const { EKS_NOT_BUILT, loadConfig, recordingAnywhere, recordingServices } = tsx.require(path.join(ROOT, 'cdk', 'lib', 'config.ts'), import.meta.url);
const { HOST_IMAGE_KEYS, SHARED_IMAGE_KEYS, loadImageLock } = tsx.require(path.join(ROOT, 'cdk', 'lib', 'upstream-image.ts'), import.meta.url);
const { EKS_ADDONS, loadEksLock } = tsx.require(path.join(ROOT, 'cdk', 'lib', 'eks-cluster-stack.ts'), import.meta.url);
const app = fs.readFileSync(path.join(ROOT, 'cdk', 'lib', 'app.ts'), 'utf8');

const jsonNames = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
const VALID_LOCK = path.join(CONFIG, 'valid', 'generations.lock.json');

/** The CDK loader's verdict: undefined when it accepts, else its message. */
function cdk(name, dir, lock) {
  try {
    loadConfig(name, dir, lock);
    return undefined;
  } catch (e) {
    return e.message;
  }
}

/** The derived recording values of an accepted file, by cdk/lib/config.ts, as the Terraform locals name them. */
const cdkRecording = (name, dir, lock) => {
  const { bbb } = loadConfig(name, dir, lock);
  return { recording_anywhere: recordingAnywhere(bbb), recording_services: recordingServices(bbb) };
};

/** The problems of a parseConfig() message, in the form local.errors has; undefined for a refusal before parsing. */
function problems(name, message) {
  const head = `config/${name}.json is invalid:\n  - `;
  if (!message.startsWith(head)) return undefined;
  // ajv names the two equal items of a uniqueItems failure; Terraform's distinct() cannot.
  return normal(message.slice(head.length).split('\n  - ').map((p) => p.replace(/ \(items ## \d+ and \d+ are identical\)/, '')));
}

/** Sorted problems with the value after ", got " in one JSON form: Terraform sorts keys and escapes < > & as \u003c. */
function normal(list) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return list.map((p) => {
    const at = p.indexOf(', got ');
    if (at < 0) return p;
    try {
      return `${p.slice(0, at)}, got ${JSON.stringify(sorted(JSON.parse(p.slice(at + 6))))}`;
    } catch {
      return p;
    }
  }).sort();
}

/** A local of the config module, through `terraform console`. */
async function local(name, dir, expression, lock, imageLockDir, eksLockDir) {
  const vars = [`-var=name=${name}`, `-var=config_dir=${dir}`, ...(lock ? [`-var=generations_lock=${lock}`] : []),
    ...(imageLockDir ? [`-var=image_lock_dir=${imageLockDir}`] : []), ...(eksLockDir ? [`-var=eks_lock_dir=${eksLockDir}`] : [])];
  const child = run(TERRAFORM, ['console', '-no-color', ...vars], { cwd: MODULE, maxBuffer: 1 << 24 });
  child.child.stdin.end(`jsonencode(${expression})\n`);
  const { stdout } = await child;
  // console prints the value as an HCL string literal of the JSON, on the last line
  return JSON.parse(JSON.parse(stdout.trim().split('\n').pop()));
}

/** The Terraform verdict: undefined when local.errors is empty, else the errors joined. */
async function terraform(name, dir, lock) {
  const errors = await local(name, dir, 'local.errors', lock);
  return errors.length === 0 ? undefined : errors.join('\n');
}

const mismatches = [];
const cases = [
  { name: 'example', dir: CONFIG },
  ...jsonNames(path.join(CONFIG, 'valid')).filter((n) => n !== 'generations.lock').map((name) => ({ name, dir: path.join(CONFIG, 'valid'), lock: VALID_LOCK })),
];
const invalidDir = path.join(CONFIG, 'invalid');
const expected = JSON.parse(fs.readFileSync(path.join(invalidDir, 'expected.json'), 'utf8'));
for (const name of jsonNames(invalidDir).filter((n) => n !== 'expected')) {
  if (!(name in expected)) mismatches.push(`config/invalid/${name}.json: no case in config/invalid/expected.json`);
}
for (const [name, expect] of Object.entries(expected)) cases.push({ name, dir: invalidDir, expect });

const queue = [...cases];
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let c = queue.shift(); c; c = queue.shift()) {
    const where = `${path.relative(ROOT, c.dir)}/${c.name}.json`;
    const verdicts = { cdk: cdk(c.name, c.dir, c.lock), terraform: await terraform(c.name, c.dir, c.lock) };
    for (const [tool, message] of Object.entries(verdicts)) {
      if (c.expect === undefined && message !== undefined) mismatches.push(`${where}: ${tool} refuses a valid configuration: ${message}`);
      if (c.expect !== undefined && message === undefined) mismatches.push(`${where}: ${tool} accepts it, expected "${c.expect}"`);
      if (c.expect !== undefined && message !== undefined && !message.includes(c.expect)) {
        mismatches.push(`${where}: ${tool} refuses it without "${c.expect}": ${message}`);
      }
    }
    // On an accepted file both derive the same recording_anywhere and recording_services (cases: config/valid/*.json).
    if (c.expect === undefined && verdicts.cdk === undefined && verdicts.terraform === undefined) {
      for (const [key, cdkValue] of Object.entries(cdkRecording(c.name, c.dir, c.lock))) {
        const tfValue = await local(c.name, c.dir, `local.${key}`, c.lock);
        if (cdkValue !== tfValue) mismatches.push(`${where}: ${key} differs: cdk ${cdkValue}, terraform ${tfValue}`);
      }
    }
    // Past the file checks, both list the same problems, word for word.
    const cdkProblems = verdicts.cdk && problems(c.name, verdicts.cdk);
    const tfProblems = verdicts.terraform && normal(verdicts.terraform.split('\n'));
    if (cdkProblems && tfProblems && JSON.stringify(cdkProblems) !== JSON.stringify(tfProblems)) {
      mismatches.push(`${where}: the problems differ:\n  cdk:       ${cdkProblems.join('\n             ')}\n  terraform: ${tfProblems.join('\n             ')}`);
    }
  }
}));

// Terraform has no time zone database; its list must be what Node.js (CDK app and scaler) accepts (tools/time-zones.mjs).
if (fs.readFileSync(TIME_ZONES_FILE, 'utf8') !== renderTimeZones(timeZones())) {
  mismatches.push(`terraform/modules/config/time-zones.json differs from the time zones of Node.js ${process.version}; write it again with: node tools/time-zones.mjs`);
}

// Terraform refuses a lock with other keys than HOST_IMAGE_KEYS and SHARED_IMAGE_KEYS (cdk/lib/upstream-image.ts); its
// lists are the same, and both accept the committed images.lock.json.
for (const [tfName, cdkName, keys] of [['host_image_keys', 'HOST_IMAGE_KEYS', HOST_IMAGE_KEYS], ['shared_image_keys', 'SHARED_IMAGE_KEYS', SHARED_IMAGE_KEYS]]) {
  const tfKeys = await local('example', CONFIG, `local.${tfName}`);
  if (JSON.stringify(tfKeys) !== JSON.stringify([...keys])) {
    mismatches.push(`terraform/modules/config/main.tf local.${tfName} ${JSON.stringify(tfKeys)} differs from ${cdkName} in cdk/lib/upstream-image.ts ${JSON.stringify(keys)}`);
  }
}
const tfImageErrors = await local('example', CONFIG, 'local.image_errors');
if (tfImageErrors.length) mismatches.push(`images.lock.json: terraform refuses it: ${tfImageErrors.join('; ')}`);
try {
  loadImageLock();
} catch (e) {
  mismatches.push(`images.lock.json: cdk refuses it: ${e.message}`);
}

// Broken copies of the two lock files, which both must refuse with the same problems. Each case changes
// the committed files in a temp dir outside the repository; past the schema only, since Terraform checks of the schema
// no more than the reference pattern.
const LOCK_CASES = {
  'a set missing a key': (l) => { delete l.hostImageSets[Object.keys(l.hostImageSets)[0]].images.alpine; },
  'a set with a shared key': (l) => { const [s] = Object.keys(l.hostImageSets); l.hostImageSets[s].images.coturn = l.images.coturn; },
  'a shared image missing, a host key among them': (l) => { delete l.images.greenlight; l.images.redis = l.images.coturn; },
  'a set without a generation': (l) => { const [s] = Object.keys(l.hostImageSets); l.hostImageSets[`${s}-copy`] = l.hostImageSets[s]; },
  'a generation with an unknown set': (_l, g) => { g.generations.g1.images = 'bbb-v9'; },
  'a generation without a set': (_l, g) => { delete g.generations.g1.images; },
  'a set reference without digest': (l) => { const [s] = Object.keys(l.hostImageSets); l.hostImageSets[s].images.redis.ref = 'redis:8.10-alpine'; },
};
const lockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'config-parity-lock-'));
try {
  for (const [name, change] of Object.entries(LOCK_CASES)) {
    const dir = path.join(lockTmp, name.replace(/[^a-z]+/g, '-'));
    fs.mkdirSync(dir);
    const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    const [lock, generations] = [read('images.lock.json'), read('generations.lock.json')];
    change(lock, generations);
    fs.writeFileSync(path.join(dir, 'images.lock.json'), JSON.stringify(lock));
    fs.writeFileSync(path.join(dir, 'generations.lock.json'), JSON.stringify(generations));
    fs.copyFileSync(path.join(ROOT, 'images.lock.schema.json'), path.join(dir, 'images.lock.schema.json'));
    let cdkProblems = [];
    try {
      loadImageLock(dir);
    } catch (e) {
      cdkProblems = e.message.split('\n  - ').slice(1);
    }
    // ajv names a pattern without quoting it as Terraform does; the case is about who refuses, so only the path counts there.
    const short = (p) => p.replace(/ must match pattern .*/, ' must match pattern');
    const tfProblems = (await local('example', CONFIG, 'local.image_errors', undefined, dir)).map(short).sort();
    cdkProblems = cdkProblems.map(short).sort();
    if (cdkProblems.length === 0 || JSON.stringify(cdkProblems) !== JSON.stringify(tfProblems)) {
      mismatches.push(`images.lock.json case "${name}": the problems differ:\n  cdk:       ${cdkProblems.join('\n             ')}\n  terraform: ${tfProblems.join('\n             ')}`);
    }
  }
} finally {
  fs.rmSync(lockTmp, { recursive: true, force: true });
}

// eks.lock.json (landing E02): Terraform's add-on list is EKS_ADDONS of cdk/lib/eks-cluster-stack.ts, both accept the
// committed lock for config/valid/eks.json, and both refuse the broken locks of EKS_LOCK_CASES with the same problems.
const VALID_DIR = path.join(CONFIG, 'valid');
const tfAddons = await local('eks', VALID_DIR, 'local.eks_addon_names');
if (JSON.stringify(tfAddons) !== JSON.stringify([...EKS_ADDONS])) {
  mismatches.push(`terraform/modules/config/main.tf local.eks_addon_names ${JSON.stringify(tfAddons)} differs from EKS_ADDONS in cdk/lib/eks-cluster-stack.ts ${JSON.stringify(EKS_ADDONS)}`);
}
// The refusal of platform eks without the preview (landing E09b, E06c-verify mutant W06): word for word.
const tfNotBuilt = await local('eks', VALID_DIR, 'local.eks_not_built');
if (tfNotBuilt !== EKS_NOT_BUILT) mismatches.push(`terraform/modules/config/main.tf local.eks_not_built differs from EKS_NOT_BUILT in cdk/lib/config.ts:\n  cdk:       ${EKS_NOT_BUILT}\n  terraform: ${tfNotBuilt}`);
const kubernetesVersion = loadConfig('eks', VALID_DIR, VALID_LOCK).eks.kubernetesVersion;
const tfEksErrors = await local('eks', VALID_DIR, 'local.eks_lock_errors', VALID_LOCK);
if (tfEksErrors.length) mismatches.push(`eks.lock.json: terraform refuses it: ${tfEksErrors.join('; ')}`);
try {
  loadEksLock(kubernetesVersion);
} catch (e) {
  mismatches.push(`eks.lock.json: cdk refuses it: ${e.message}`);
}
const EKS_LOCK_CASES = {
  'an add-on missing': (l) => { delete l.addons['amazon-cloudwatch-observability']; },
  'an unknown add-on': (l) => { l.addons.coredns = l.addons['aws-efs-csi-driver']; },
  'a version without its EKS build': (l) => { l.addons['aws-efs-csi-driver'].version = 'v3.6.0'; },
  'an add-on not pinned for the Kubernetes version': (l) => { l.addons['aws-efs-csi-driver'].kubernetesVersions = ['1.36']; },
};
const eksTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'config-parity-eks-'));
try {
  for (const [name, change] of Object.entries(EKS_LOCK_CASES)) {
    const dir = path.join(eksTmp, name.replace(/[^a-z]+/g, '-'));
    fs.mkdirSync(dir);
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'eks.lock.json'), 'utf8'));
    change(lock);
    fs.writeFileSync(path.join(dir, 'eks.lock.json'), JSON.stringify(lock));
    fs.copyFileSync(path.join(ROOT, 'eks.lock.schema.json'), path.join(dir, 'eks.lock.schema.json'));
    let cdkProblems = [];
    try {
      loadEksLock(kubernetesVersion, dir);
    } catch (e) {
      cdkProblems = e.message.split('\n  - ').slice(1);
    }
    const short = (p) => p.replace(/ must match pattern .*/, ' must match pattern');
    const tfProblems = (await local('eks', VALID_DIR, 'local.eks_lock_errors', VALID_LOCK, undefined, dir)).map(short).sort();
    cdkProblems = cdkProblems.map(short).sort();
    if (cdkProblems.length === 0 || JSON.stringify(cdkProblems) !== JSON.stringify(tfProblems)) {
      mismatches.push(`eks.lock.json case "${name}": the problems differ:\n  cdk:       ${cdkProblems.join('\n             ')}\n  terraform: ${tfProblems.join('\n             ')}`);
    }
  }
} finally {
  fs.rmSync(eksTmp, { recursive: true, force: true });
}

// Every refused file is a run of terraform test as well (plan with the mock provider, expect_failures).
const tftest = fs.readFileSync(path.join(ROOT, 'terraform', 'tests', 'config.tftest.hcl'), 'utf8');
for (const name of jsonNames(invalidDir).filter((n) => n !== 'expected')) {
  if (!tftest.includes(`name       = "${name}"`)) mismatches.push(`terraform/tests/config.tftest.hcl: no run for config/invalid/${name}.json`);
}

// The modules wait for each other as the stacks do (cdk/lib/app.ts DEPENDS_ON).
const cdkOrder = Object.fromEntries([...app.match(/DEPENDS_ON[^{]*\{([^}]*)\}/)[1].matchAll(/(\w+): \[([^\]]*)\]/g)]
  .map(([, layer, deps]) => [layer.toLowerCase(), [...deps.matchAll(/'(\w+)'/g)].map((d) => d[1].toLowerCase())]));
const main = fs.readFileSync(path.join(ROOT, 'terraform', 'main.tf'), 'utf8');
const tfOrder = Object.fromEntries([...main.matchAll(/module "(\w+)" \{[^}]*?source\s*=\s*"\.\/modules\/\w+"(?:[^}]*?depends_on\s*=\s*\[([^\]]*)\])?/g)]
  .filter(([, name]) => name !== 'config')
  .map(([, name, deps]) => [name, [...(deps ?? '').matchAll(/module\.(\w+)/g)].map((d) => d[1])]));
if (JSON.stringify(tfOrder) !== JSON.stringify(cdkOrder)) {
  mismatches.push(`terraform/main.tf module order ${JSON.stringify(tfOrder)} differs from DEPENDS_ON in cdk/lib/app.ts ${JSON.stringify(cdkOrder)}`);
}
// The Scaler layer of platform eks (module.scaler_eks, landing E06c) waits for what the Scaler stack waits for.
const scalerEks = main.match(/module "scaler_eks" \{[^}]*?source\s*=\s*"\.\/modules\/scaler\/eks"[^}]*?depends_on\s*=\s*\[([^\]]*)\]/);
const scalerEksOrder = scalerEks ? [...scalerEks[1].matchAll(/module\.(\w+)/g)].map((d) => d[1]) : null;
if (JSON.stringify(scalerEksOrder) !== JSON.stringify(cdkOrder.scaler)) {
  mismatches.push(`terraform/main.tf module scaler_eks waits for ${JSON.stringify(scalerEksOrder)}, DEPENDS_ON in cdk/lib/app.ts has Scaler ${JSON.stringify(cdkOrder.scaler)}`);
}

for (const m of mismatches.sort()) console.log(m);
console.error(`config-parity: ${cases.length} cases (${cases.length - Object.keys(expected).length} valid, ${Object.keys(expected).length} invalid), ${Object.keys(LOCK_CASES).length} broken image locks, ${Object.keys(EKS_LOCK_CASES).length} broken EKS locks, ${mismatches.length} mismatch(es)`);
process.exitCode = mismatches.length ? 1 : 0;
