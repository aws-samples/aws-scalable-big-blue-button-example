#!/usr/bin/env node
// Licence check: upstream code never enters this repository.
//
//   node tools/licence-check.mjs [--require-upstream] [--root <dir>] [--upstream-dir <dir>]... [<image-json>...]
//
// Rule 1  a file carries an SPDX LGPL/AGPL identifier or a BigBlueButton Inc. / Blindside Networks copyright head.
// Rule 2  a file has the same normalised SHA-256 as a file of a pinned upstream state (UPSTREAM below). Every host
//         image set of images.lock.json names the compose state it was read from (field upstream); a state that
//         UPSTREAM does not pin is a finding, so rules 2 and 3 always compare with the state of every set.
// Rule 3  a file shares 8 or more consecutive lines with an upstream file (blank and brace-only lines not counted).
// Rule 4  an image reference in cdk/cdk.out/*.template.json, in *.tf files or in the <image-json> files
//         (ECS task definitions, Terraform plan JSON) is not @sha256: pinned or not in images.lock.json (images or
//         any set of hostImageSets). An image the CDK app builds itself (a container asset, repository
//         cdk-<qualifier>-container-assets-...) passes when every committed Dockerfile pins each FROM by @sha256: digest.
// Rule 5  .gitmodules, cdk.out/, repos/, .terraform/, *.tfstate*, *.tfplan or *.s3.tfbackend is committed.
// Rule 6  a single upstream file of images.lock.json (files: Scalelite's AGPL-3.0 post-publish hook) that the deployment
//         carries is not byte for byte the pinned one. Both paths are read wherever rule 4 reads: the slot hosts'
//         user data (UserData, user_data: gzip and base64 of the cloud-config; each write_files entry whose path ends
//         with the file's name) and the recording worker's container environment (landing S1-06c: a variable named after
//         the key, SCALELITE_POST_PUBLISH, and <name>_SHA256 beside it, which must name the pinned SHA-256).
//
// Rules 2 and 3 fetch the upstream states with git into a temporary directory outside the repository and
// delete it afterwards. Without network they are skipped and say so; --require-upstream (CI) makes that a
// finding. --upstream-dir uses an already fetched tree instead (offline work, tests).
// Output: one line per finding, `<file>:<line>: rule <n>: <what>`, on stdout; notes on stderr.
// Exit: 0 clean, 1 findings, 2 usage.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

/** Pinned upstream states, fetched by full commit id so that a moved tag cannot change them. */
export const UPSTREAM = [
  // bbb4 head on 2026-11-11, the compose state of the host image set bbb-v4.0.2 in images.lock.json.
  { name: 'bigbluebutton/docker@2af25e4', url: 'https://github.com/bigbluebutton/docker.git', commit: '2af25e492204d6d86a387a92a9b7874b905550b1' },
  // The state the first inventory was read from (v4.0.1); no longer on the bbb4 branch after its rebase on 2026-11-11.
  { name: 'bigbluebutton/docker@bd97eb4', url: 'https://github.com/bigbluebutton/docker.git', commit: 'bd97eb4146eee83c74209ac9eba35d6858516f39' },
  { name: 'blindsidenetworks/scalelite@v1.8.7', url: 'https://github.com/blindsidenetworks/scalelite.git', commit: '7aa7bfdf2fa72a66bcabaa85dc09c9cc2823794d' },
  { name: 'bigbluebutton/greenlight@release-3.9.1', url: 'https://github.com/bigbluebutton/greenlight.git', commit: '6b571745796e80d53fbd7ae2479a5b58b8e8e522' },
];

/** Rule 1 does not apply to these files; each names the patterns only to look for them. */
export const RULE1_ALLOW = {
  'tools/licence-check.mjs': 'holds the rule 1 patterns',
  'tools/test/licence-check.test.mjs': 'builds rule 1 fixtures',
};

/** Rule 3 does not apply to files whose path matches; rule 2 still does. */
export const RULE3_ALLOW = [
  // npm writes it from our package.json; on 2026-11-11 cdk/package-lock.json shared 39 runs of 8 to 18
  // lines of dependency records (name, version, resolved, integrity) with Greenlight's package-lock.json.
  [/(^|\/)package-lock\.json$/, 'npm lock file: shared dependency records, not upstream text'],
];

const MIN_RUN = 8;
const MAX_UPSTREAM_FILE = 1024 * 1024;
const SPDX = /SPDX-License-Identifier:[^\n]*\b(?:LGPL|AGPL)-/;
const COPYRIGHT = /copyright\b[^\n]{0,80}?\b(?:BigBlueButton\s+Inc|Blindside\s+Networks)/i;
const FORBIDDEN = [
  [/^\.gitmodules$/, '.gitmodules (no git submodules)'],
  [/(^|\/)cdk\.out\//, 'cdk.out/ (synth output)'],
  [/(^|\/)repos\//, 'repos/ (copied upstream repositories)'],
  [/(^|\/)\.terraform\//, '.terraform/ (Terraform working directory)'],
  [/\.tfstate/, '*.tfstate* (Terraform state)'],
  [/\.tfplan$/, '*.tfplan (Terraform plan)'],
  [/\.s3\.tfbackend$/, '*.s3.tfbackend (backend settings of one account)'],
];
/** The repository CDK pushes its container assets to (cdk bootstrap, any qualifier). */
const CDK_ASSET_IMAGE = /\/cdk-[a-z0-9]+-container-assets-[^/]+:[0-9a-f]{64}$/;
const DIGEST_REF = /^(?<repo>[^@]+?)(?::(?<tag>[\w][\w.-]{0,127}))?@(?<digest>sha256:[0-9a-f]{64})$/;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { requireUpstream: false, root: process.cwd(), upstreamDirs: [], imageFiles: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--require-upstream') opts.requireUpstream = true;
    else if (a === '--root') opts.root = value();
    else if (a === '--upstream-dir') opts.upstreamDirs.push(value());
    else if (a === '-h' || a === '--help') throw new UsageError('');
    else if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
    else opts.imageFiles.push(a);
  }
  return opts;
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

/** Text normalised for comparison: LF endings, no trailing blanks per line, no trailing blank lines. */
function normalise(buf) {
  if (buf.includes(0)) return buf; // binary: compared as is
  return Buffer.from(buf.toString('utf8').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n+$/, ''));
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Lines that count for rule 3, with their 1-based line number; blank and brace-only lines dropped. */
function countedLines(text) {
  const out = [];
  text.replace(/\r\n?/g, '\n').split('\n').forEach((l, i) => {
    const t = l.trim();
    if (!/^[\s{}()[\];,]*$/.test(t)) out.push([t, i + 1]);
  });
  return out;
}

const windowKey = (lines, i) => sha256(lines.slice(i, i + MIN_RUN).map((l) => l[0]).join('\n'));

function* walk(dir, base = dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full, base);
    else if (entry.isFile()) yield path.relative(base, full).split(path.sep).join('/');
  }
}

/** Indexes the upstream trees for rules 2 and 3. */
function indexUpstream(trees) {
  const hashes = new Map();
  const windows = new Map();
  for (const { name, dir } of trees) {
    for (const rel of walk(dir)) {
      const buf = fs.readFileSync(path.join(dir, rel));
      const norm = normalise(buf);
      if (norm.length === 0) continue;
      const where = `${name}:${rel}`;
      if (!hashes.has(sha256(norm))) hashes.set(sha256(norm), where);
      if (buf.includes(0) || buf.length > MAX_UPSTREAM_FILE) continue;
      const lines = countedLines(buf.toString('utf8'));
      for (let i = 0; i + MIN_RUN <= lines.length; i++) {
        const key = windowKey(lines, i);
        if (!windows.has(key)) windows.set(key, `${where}:${lines[i][1]}`);
      }
    }
  }
  return { hashes, windows };
}

/** Fetches every UPSTREAM state into a fresh temp dir; returns the trees, or the reason it could not. */
function fetchUpstream(root, tmp) {
  if (path.resolve(tmp).startsWith(path.resolve(root) + path.sep)) throw new Error(`temp dir ${tmp} is inside the repository`);
  const trees = [];
  for (const [i, u] of UPSTREAM.entries()) {
    const dir = path.join(tmp, String(i));
    fs.mkdirSync(dir);
    try {
      git(dir, ['init', '-q']);
      git(dir, ['fetch', '-q', '--depth', '1', u.url, u.commit]);
      git(dir, ['-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD']);
    } catch (e) {
      return { reason: `${u.name}: ${String(e.stderr || e.message).trim().split('\n').pop()}` };
    }
    trees.push({ name: u.name, dir });
  }
  return { trees };
}

/** The repository's files: committed, staged and untracked but not ignored. */
function repoFiles(root, cached) {
  const args = cached ? ['ls-files', '-z', '--cached'] : ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  return [...new Set(git(root, args).split('\0').filter(Boolean))].filter((f) => fs.existsSync(path.join(root, f)));
}

/**
 * A tiny JSON Schema check for the keywords images.lock.schema.json uses; any other keyword is refused. $ref: only a
 * pointer into the same schema (#/a/b), resolved against `root`.
 */
export function schemaErrors(schema, value, at = '', root = schema) {
  const known = new Set(['$schema', '$id', '$ref', 'title', 'description', 'type', 'required', 'properties', 'additionalProperties',
    'propertyNames', 'minProperties', 'items', 'minItems', 'uniqueItems', 'enum', 'pattern']);
  const unknown = Object.keys(schema).filter((k) => !known.has(k));
  if (unknown.length) return [`schema keyword ${unknown.join(', ')} is not supported by this check`];
  if (schema.$ref !== undefined) {
    if (!/^#(\/[^/]+)*$/.test(schema.$ref)) return [`schema $ref ${schema.$ref} is not a pointer into the same schema`];
    const target = schema.$ref.split('/').slice(1).reduce((node, part) => node?.[part], root);
    if (target === undefined) return [`schema $ref ${schema.$ref} points at nothing`];
    return schemaErrors(target, value, at, root);
  }
  const errors = [];
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (schema.type && schema.type !== type) return [`${at || '/'} must be ${schema.type}, got ${type}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} must be one of ${schema.enum.join(', ')}, got ${JSON.stringify(value)}`);
  if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${at} ${JSON.stringify(value)} does not match ${schema.pattern}`);
  if (type === 'object') {
    for (const r of schema.required ?? []) if (!(r in value)) errors.push(`${at}/${r} is missing`);
    if (schema.minProperties && Object.keys(value).length < schema.minProperties) errors.push(`${at || '/'} has too few entries`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.propertyNames) errors.push(...schemaErrors(schema.propertyNames, k, `${at}/${k} (name)`, root));
      const sub = schema.properties?.[k] ?? schema.additionalProperties;
      if (sub === false) errors.push(`${at}/${k} is not a known field`);
      else if (sub && sub !== true) errors.push(...schemaErrors(sub, v, `${at}/${k}`, root));
    }
  }
  if (type === 'array') {
    if (schema.minItems && value.length < schema.minItems) errors.push(`${at} needs at least ${schema.minItems} items`);
    if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) errors.push(`${at} has duplicate items`);
    if (schema.items) value.forEach((v, i) => errors.push(...schemaErrors(schema.items, v, `${at}/${i}`, root)));
  }
  return errors;
}

/**
 * Reads and checks images.lock.json; returns the entries of images and of every host image set, or pushes findings.
 * A set whose upstream compose state UPSTREAM does not pin is a finding of rules 2 and 3.
 */
function readLock(root, finding) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  let lock;
  let schema;
  try {
    lock = read('images.lock.json');
    schema = read('images.lock.schema.json');
  } catch (e) {
    finding('images.lock.json', 1, 4, `cannot read the lock file or its schema: ${e.message}`);
    return [];
  }
  const errors = schemaErrors(schema, lock);
  for (const e of errors) finding('images.lock.json', 1, 4, `does not match images.lock.schema.json: ${e}`);
  if (errors.length) return [];
  for (const [name, set] of Object.entries(lock.hostImageSets)) {
    if (!UPSTREAM.some((u) => u.name === set.upstream)) {
      finding('images.lock.json', 1, '2/3', `host image set ${name} names the upstream state ${set.upstream}, which UPSTREAM in tools/licence-check.mjs does not pin`);
    }
  }
  const entries = [['', lock.images], ...Object.entries(lock.hostImageSets).map(([name, set]) => [`${name}/`, set.images])];
  return entries.flatMap(([prefix, images]) => Object.entries(images).map(([key, e]) => ({ key: prefix + key, ...e, ...DIGEST_REF.exec(e.ref).groups })));
}

/** Why `ref` is not allowed, or undefined. */
function imageProblem(ref, lock) {
  const m = DIGEST_REF.exec(ref);
  if (!m) return `image ${ref} is not pinned by @sha256: digest`;
  const { repo, tag, digest } = m.groups;
  const entries = lock.filter((e) => e.digest === digest);
  if (entries.length === 0) return `image ${ref} has a digest that is not in images.lock.json`;
  // A mirror (ECR pull-through cache) may put a registry and prefix in front of the upstream name.
  const fits = (e) => [e.repo, `library/${e.repo}`].some((n) => repo === n || repo.endsWith(`/${n}`)) && (!tag || tag === e.tag);
  if (!entries.some(fits)) return `image ${ref} uses the digest of ${entries.map((e) => e.ref).join(', ')} under another name or tag`;
  return undefined;
}

/** A CloudFormation value as a string; intrinsics become ${...} so that a token is never a digest. */
function cfnString(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    if (Array.isArray(v['Fn::Join'])) return v['Fn::Join'][1].map(cfnString).join(v['Fn::Join'][0]);
    if (typeof v['Fn::Sub'] === 'string') return v['Fn::Sub'];
    if (Array.isArray(v['Fn::Sub'])) return v['Fn::Sub'][0];
  }
  return '${' + JSON.stringify(v) + '}';
}

/** Image references in JSON: the Image/image of each container definition, also inside JSON-encoded strings. */
function jsonImages(value, out = [], inContainers = false) {
  if (typeof value === 'string') {
    if (/^\s*[[{]/.test(value)) {
      try {
        jsonImages(JSON.parse(value), out, inContainers);
      } catch { /* not JSON */ }
    }
  } else if (Array.isArray(value)) {
    for (const v of value) {
      if (inContainers && v && typeof v === 'object' && ('Image' in v || 'image' in v)) out.push(cfnString(v.Image ?? v.image));
      jsonImages(v, out, false);
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) jsonImages(v, out, /^container_?definitions$/i.test(k));
  }
  return out;
}

/** The single upstream files of images.lock.json: key, the file name of its URL, the environment name, the pinned SHA-256. */
function lockedFiles(root) {
  try {
    const files = JSON.parse(fs.readFileSync(path.join(root, 'images.lock.json'), 'utf8')).files ?? {};
    return Object.entries(files).map(([key, f]) => ({ key, base: f.url.split('/').pop(), env: key.toUpperCase().replace(/-/g, '_'), sha256: f.sha256 }));
  } catch {
    return []; // rule 4 reports an unreadable lock
  }
}

/** Rule 6 on one parsed JSON file: every copy of a locked file it carries, checked against its SHA-256. Returns the copies. */
function upstreamCopies(value, files, problem) {
  let copies = 0;
  const env = (list) => {
    const vars = Object.fromEntries(list.filter((e) => e && typeof e === 'object').map((e) => [e.Name ?? e.name, e.Value ?? e.value]));
    for (const f of files) {
      if (!(f.env in vars)) continue;
      copies++;
      if (typeof vars[f.env] !== 'string' || sha256(Buffer.from(vars[f.env], 'utf8')) !== f.sha256) problem(`${f.key} in a container environment (${f.env}) is not the file images.lock.json pins (SHA-256 ${f.sha256})`);
      if (vars[`${f.env}_SHA256`] !== f.sha256) problem(`${f.env}_SHA256 beside it is not the pinned SHA-256 ${f.sha256}`);
    }
  };
  const userData = (text) => {
    let cloudConfig;
    try {
      cloudConfig = zlib.gunzipSync(Buffer.from(text, 'base64')).toString('utf8');
    } catch {
      return; // not gzip: no cloud-config of ours
    }
    for (const f of files) {
      for (const m of cloudConfig.matchAll(/^ {2}- path: (\S+)\n(?: {4}\w+: .*\n)*? {4}content: (".*")$/gm)) {
        if (!m[1].endsWith(`/${f.base}`)) continue;
        copies++;
        if (sha256(Buffer.from(JSON.parse(m[2]), 'utf8')) !== f.sha256) problem(`${f.key} in the user data at ${m[1]} is not the file images.lock.json pins (SHA-256 ${f.sha256})`);
      }
    }
  };
  const walk = (v, key) => {
    if (typeof v === 'string') {
      if (/^(UserData|user_data)$/.test(key)) userData(v);
      else if (/^\s*[[{]/.test(v)) {
        try {
          walk(JSON.parse(v), key);
        } catch { /* not JSON */ }
      }
    } else if (Array.isArray(v)) {
      if (/^environment$/i.test(key)) env(v);
      v.forEach((x) => walk(x, ''));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, k);
    }
  };
  walk(value, '');
  return copies;
}

const lineOf = (text, needle) => Math.max(1, text.slice(0, Math.max(0, text.indexOf(needle))).split('\n').length);

export function run(argv) {
  const opts = parseArgs(argv);
  const root = path.resolve(opts.root);
  try {
    git(root, ['rev-parse', '--git-dir']);
  } catch {
    throw new UsageError(`${root} is not a git repository`);
  }
  const findings = [];
  const notes = [];
  const finding = (file, line, rule, what) => findings.push(`${file}:${line}: rule ${rule}: ${what}`);
  const files = repoFiles(root, false);

  // Rule 5: what must never be committed.
  for (const f of repoFiles(root, true)) {
    const hit = FORBIDDEN.find(([re]) => re.test(f));
    if (hit) finding(f, 1, 5, `committed ${hit[1]}`);
  }

  // Rule 1: licence and copyright heads.
  const texts = new Map();
  for (const f of files) {
    const buf = fs.readFileSync(path.join(root, f));
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    texts.set(f, text);
    if (f in RULE1_ALLOW) continue;
    for (const re of [SPDX, COPYRIGHT]) {
      const m = re.exec(text);
      if (m) finding(f, lineOf(text, m[0]), 1, `upstream licence head "${m[0].trim()}"`);
    }
  }

  // Rules 2 and 3: comparison with the pinned upstream states.
  let tmp;
  try {
    let trees = opts.upstreamDirs.map((d) => ({ name: path.basename(d), dir: path.resolve(d) }));
    if (trees.length === 0) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-check-'));
      const got = fetchUpstream(root, tmp);
      if (got.reason) {
        trees = [];
        if (opts.requireUpstream) finding('-', 0, '2/3', `upstream states not fetched (--require-upstream): ${got.reason}`);
        else notes.push(`rule 2/3 skipped: no network (${got.reason})`);
      } else trees = got.trees;
    }
    if (trees.length > 0) {
      const { hashes, windows } = indexUpstream(trees);
      for (const f of files) {
        const norm = normalise(fs.readFileSync(path.join(root, f)));
        if (norm.length > 0 && hashes.has(sha256(norm))) finding(f, 1, 2, `same content as ${hashes.get(sha256(norm))}`);
        if (!texts.has(f) || RULE3_ALLOW.some(([re]) => re.test(f))) continue;
        const lines = countedLines(texts.get(f));
        for (let i = 0; i + MIN_RUN <= lines.length; i++) {
          const hit = windows.get(windowKey(lines, i));
          if (!hit) continue;
          let end = i;
          while (end + MIN_RUN < lines.length && windows.has(windowKey(lines, end + 1))) end++;
          finding(f, lines[i][1], 3, `${end - i + MIN_RUN} lines as in ${hit}`);
          i = end + MIN_RUN - 1;
        }
      }
      notes.push(`rules 2 and 3 compared ${files.length} files with ${trees.map((t) => t.name).join(', ')}`);
    }
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Rule 4: image references.
  const lock = readLock(root, finding);
  const locked = lockedFiles(root);
  let copies = 0;
  let assetImages = 0;
  const check = (file, text, refs) => {
    for (const ref of refs) {
      if (CDK_ASSET_IMAGE.test(ref)) {
        assetImages++;
        continue;
      }
      const problem = imageProblem(ref, lock);
      if (problem) finding(file, lineOf(text, ref.split('${')[0] || ref), 4, problem);
    }
  };
  const jsonFile = (rel, full) => {
    const text = fs.readFileSync(full, 'utf8');
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      finding(rel, 1, 4, `not valid JSON: ${e.message}`);
      return;
    }
    check(rel, text, jsonImages(json));
    copies += upstreamCopies(json, locked, (what) => finding(rel, 1, 6, what));
  };
  const cdkOut = path.join(root, 'cdk', 'cdk.out');
  if (fs.existsSync(cdkOut)) {
    const templates = fs.readdirSync(cdkOut).filter((f) => f.endsWith('.template.json'));
    for (const t of templates) jsonFile(`cdk/cdk.out/${t}`, path.join(cdkOut, t));
    notes.push(`rule 4 read ${templates.length} templates in cdk/cdk.out`);
  } else notes.push('rule 4: cdk/cdk.out not present (run cdk synth first), synthesized templates not read');
  // The load generator app (cdk/bin/loadtest.ts), when synthesized.
  const loadtestOut = path.join(root, 'cdk', 'cdk.out.loadtest');
  if (fs.existsSync(loadtestOut)) {
    const templates = fs.readdirSync(loadtestOut).filter((f) => f.endsWith('.template.json'));
    for (const t of templates) jsonFile(`cdk/cdk.out.loadtest/${t}`, path.join(loadtestOut, t));
    notes.push(`rule 4 read ${templates.length} templates in cdk/cdk.out.loadtest`);
  }
  for (const f of files.filter((f) => f.endsWith('.tf'))) {
    // shortcut: only literal strings; an image taken from a variable is checked in the plan JSON.
    const text = texts.get(f) ?? '';
    check(f, text, [...text.matchAll(/\bimage"?\s*[=:]\s*"([^"]+)"/g)].map((m) => m[1]));
  }
  for (const f of opts.imageFiles) jsonFile(f, path.resolve(f));
  // The images built from this repository's Dockerfiles: their base images are pinned where they are named.
  for (const f of files.filter((f) => /(^|\/)Dockerfile$/.test(f))) {
    const text = texts.get(f) ?? '';
    text.split('\n').forEach((line, i) => {
      const m = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/i.exec(line);
      if (m && !/@sha256:[0-9a-f]{64}$/.test(m[1])) finding(f, i + 1, 4, `base image ${m[1]} is not pinned by @sha256: digest`);
    });
  }
  if (assetImages) notes.push(`rule 4: ${assetImages} image(s) built by the CDK app from a Dockerfile of this repository`);
  notes.push(`rule 6 checked ${copies} copies of the single upstream files (user data, container environment)`);

  return { findings, notes };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { findings, notes } = run(process.argv.slice(2));
    for (const n of notes) console.error(`licence-check: ${n}`);
    for (const f of findings) console.log(f);
    console.error(`licence-check: ${findings.length} finding(s)`);
    process.exitCode = findings.length ? 1 : 0;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    if (e.message) console.error(`licence-check: ${e.message}`);
    console.error('usage: node tools/licence-check.mjs [--require-upstream] [--root <dir>] [--upstream-dir <dir>]... [<image-json>...]');
    process.exitCode = 2;
  }
}
