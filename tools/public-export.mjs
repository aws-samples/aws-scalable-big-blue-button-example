// Public export (landing PUB1, the owner's question of 2026-12-08): writes the tree a public release would hold,
// from one commit, into a directory outside the repository, and fails when that tree leaks. It publishes
// nothing: it adds no remote, pushes nothing and makes no network call; the only program it starts is git.
//
//   node tools/public-export.mjs --out <dir> [--ref <tag or commit>] [--init-repo]
//
// 1. export   the files git tracks at --ref (default HEAD; never the working copy), without the paths of EXCLUDED.
//             A tree path with an empty, `.`, `..` or `.git` segment, or one that occurs twice, is refused before
//             anything is written, and no file is written outside --out, also not through a symlink of the export:
//             a file is never written over an entry the export already wrote.
// 2. scan     every exported file for keys and tokens, 12-digit account numbers and hosted zone ids that are no
//             documented placeholder or obvious test value, the authors and the git identity of this repository,
//             the values of the git-ignored sandbox.env and config/sandbox.json, internal hosts and internal tool
//             names, and symlinks that point outside the export (symlink-out). A hit prints the file, the line and
//             the pattern's name, never the matched text.
// 3. checks   README.md names LGPL-3.0 and AGPL-3.0, LICENSE.md is the MIT-0 text unchanged, no tracked *.sh or *.py,
//             every relative link of an exported markdown file reaches an exported file
// 4. --init-repo, only when 2 and 3 pass: `git init` in --out and one commit 'Initial public release from <tag>'
//             ('Initial public release candidate from <tag>' for an -rc tag or a commit without a tag) by the
//             neutral author of NEUTRAL, set on that commit only. No remote.
//
// Exit 0: written, no hit, every check passed. 1: a hit or a failed check (the tree stays for reading, no repository
// is made). 2: usage, or a refusal (--out not empty or inside the repository, unknown --ref, an unsafe or duplicate
// tree path, a git error).
// Publication itself needs the formal security review first (README.md, Public release).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Paths left out of every public export, each with its reason. A path ending in / is a directory. */
export const EXCLUDED = [
  { path: '.kiro/', reason: 'the team\'s steering file: it names the internal GitLab host, the test account\'s role and internal tools (security package hygiene.md, H-08)' },
  { path: 'docs/security/', reason: 'the security review package: written for the reviewer, it names internal hosts, review processes and tools (hygiene.md, H-09)' },
  { path: '.threatmodel/', reason: 'the threat model files of the security review package (hygiene.md, H-09); a cleaned copy goes public only on the owner\'s word' },
  // The name is joined at run time, so that this line is no agent-material hit of the publication tool's scan.
  { path: ['DONE', 'md'].join('.'), reason: 'the owner\'s done list for the team: it points at files on the team\'s host, not at the product' },
];

/** The author and committer of the --init-repo commit: the neutral identity the publication step uses, no person. */
export const NEUTRAL = { name: 'Project Maintainers', email: 'noreply@example.invalid' };

/** The git blob id of LICENSE.md, the MIT No Attribution text with the Amazon copyright line. */
export const LICENCE_BLOB = 'de5a586a2067d0246eb25fd19888273458dd9b21';

/** 12-digit numbers and hosted zone ids that are documented examples or published values, not accounts or zones. */
const PLACEHOLDER_NUMBERS = new Set(['123456789012', '111122223333', '210987654321', '000000000000', '999999999999', '444455556666']);
const PLACEHOLDER_ZONES = new Map([
  ['Z0123456789EXAMPLE', 'the documentation placeholder of this repository'],
  ['Z3F0SRJ5LGBH90', 'the canonical hosted zone id of Network Load Balancers in eu-central-1, published in the AWS endpoints table (terraform/tests/mocks)'],
]);
/** Files whose Amazon e-mail address is intended: the code of conduct contact every aws-samples repository carries. */
const MAIL_FILES = new Set(['CODE_OF_CONDUCT.md']);

/** Patterns no file is exempt from. */
const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY/],
  // AWS key ids ending in EXAMPLE are the documented examples of the AWS SDK documentation.
  ['token', /\b(?:AKIA|ASIA|AIDA|AROA)(?![0-9A-Z]{9}EXAMPLE\b)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}/],
];
// A digit run inside a hash (letters, + or / beside it) or the last group of a UUID is no account number.
const ACCOUNT = /(?<![0-9A-Za-z+/]|-[0-9a-fA-F]{4}-)[0-9]{12}(?![0-9A-Za-z+/=])/g;
/** Author names of the forge's own merge commits, not of a person. */
const FORGE_NAMES = new Set(['gitlab', 'github']);
const ZONE = /(?<![0-9A-Za-z])Z(?=[0-9A-Z]*[0-9])[0-9A-Z]{12,32}(?![0-9A-Za-z])/g;
const MAIL = /[\w.+-]+@(?:[a-z0-9-]+\.)*amazon\.[a-z.]{2,6}\b/i;

/** Patterns of internal names. The character classes keep this file from matching itself. */
const WORD_PATTERNS = [
  ['internal-host', /\baws\.de[v]\b|\ba2z\.co[m]\b|\bamazon\.de[v]\b|\bt\.cor[p]\b|\bcorp\.amazo[n]\b|\b(?:issues|sim|tt|w|code|quip)\.amazo[n]\b|(?<![\w-])(?:[a-z0-9-]+\.)+(?<!aws\.)amazon\.co[m]\b/i],
  ['internal-tool', /\bisengar[d]\b|\bmidway[-_ ]?(?:auth|cookie|login|token|sso)\b|\bmwini[t]\b|\bbindl[e]\b|\bauto[ _-]?sd[e]\b|\btalo[s]\b|\bappse[c]\b|\bpcs[r]\b|\bamazon[- ]interna[l]\b|\bbrazil[- ](?:build|workspace|package)|\bcloud deskto[p]\b|\bkirocre[w]\b|\bkiro cre[w]\b/i],
  // The internal sign-in, capitalised; the Pacific time zone of the same name is no hit.
  ['internal-tool', /(?<!Pacific\/)\bMidwa[y]\b/],
  ['agent-material', /(?:^|\/)\.(?:kir[o]|claud[e]|curso[r]|amazon[q]|code[x])(?:\/|$)|\b(?:AGENTS|CLAUDE|DON[E])\.md\b/i],
];
/** The files that hold the patterns and lists above; the word patterns do not apply to them, every other pattern does. */
const SELF = new Set(['tools/public-export.mjs', 'tools/test/public-export.test.mjs']);

/**
 * A 12-digit number nobody would mistake for an account: a placeholder, counting digits, mirrored, periodic, one
 * digit in at least eight places, or up to four runs of equal digits.
 */
export function obviousTestNumber(n) {
  if (PLACEHOLDER_NUMBERS.has(n)) return true;
  const d = [...n].map(Number);
  if (Math.max(...[...new Set(d)].map((x) => d.filter((y) => y === x).length)) >= 8) return true;
  const step = (d[1] - d[0] + 10) % 10;
  if ((step === 1 || step === 9 || step === 0) && d.every((x, i) => i === 0 || (x - d[i - 1] + 10) % 10 === step)) return true;
  if (n === [...n].reverse().join('')) return true;
  for (let p = 1; p <= 6; p += 1) if (12 % p === 0 && n === n.slice(0, p).repeat(12 / p)) return true;
  return n.replace(/(.)\1*/g, '$1').length <= 4 && /^(?:(.)\1{2,})+$/.test(n);
}

function git(args, cwd, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const r = spawnSync('git', args, { cwd, input, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Refusal(`git ${args.slice(0, 2).join(' ')} failed: ${String(r.stderr).trim().slice(0, 300)}`);
  return r.stdout;
}

class Refusal extends Error {}

const excluded = (p) => EXCLUDED.find((e) => (e.path.endsWith('/') ? p.startsWith(e.path) : p === e.path));

/** Every tracked file of the commit: path, mode, content. */
function readTree(repo, sha) {
  const list = git(['ls-tree', '-r', '-z', '--full-tree', sha], repo).toString('utf8').split('\0').filter(Boolean)
    .map((l) => { const [meta, p] = l.split('\t'); const [mode, type, id] = meta.split(' '); return { mode, type, id, path: p }; });
  const sub = list.find((f) => f.type !== 'blob');
  if (sub) throw new Refusal(`${sub.path} is a ${sub.type}, not a file; the export takes files only`);
  // A crafted commit (git mktree) can hold such a segment; git fsck warns, ls-tree lists it.
  const unsafe = list.find((f) => f.path.split('/').some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git'));
  if (unsafe) throw new Refusal(`tree path ${JSON.stringify(unsafe.path)} has an empty, ".", ".." or ".git" segment; nothing was written`);
  // A crafted tree can name one path twice (git fsck: duplicateEntries), e.g. a symlink and then a file.
  const seen = new Set();
  const dup = list.find((f) => seen.size === seen.add(f.path).size);
  if (dup) throw new Refusal(`tree path ${JSON.stringify(dup.path)} occurs twice in the tree; nothing was written`);
  return list;
}

/** The file an exported path is written to (out: a real path); refused when it would land outside out, also through a symlink. */
export function destination(out, rel) {
  const dst = path.join(out, ...rel.split('/'));
  // realish resolves the symlinks the export has written so far, so `..` and a link out of --out are both caught.
  if (dst === out || !inside(realish(path.dirname(dst)), out)) {
    throw new Refusal(`tree path ${JSON.stringify(rel)} would be written outside --out ${out}; the export stops here`);
  }
  return dst;
}

function readBlobs(repo, files) {
  if (files.length === 0) return;
  const out = git(['cat-file', '--batch'], repo, files.map((f) => f.id).join('\n') + '\n');
  let at = 0;
  for (const f of files) {
    const nl = out.indexOf(0x0a, at);
    const size = Number(out.subarray(at, nl).toString().split(' ')[2]);
    f.data = out.subarray(nl + 1, nl + 1 + size);
    at = nl + 2 + size;
  }
}

/** The values of the git-ignored stage files that no public file may hold, minus those of the committed examples. */
function localValues(dirs, tracked) {
  const values = new Set();
  const leaves = (v, acc) => {
    if (v && typeof v === 'object') Object.values(v).forEach((x) => leaves(x, acc));
    else if (v !== null && v !== undefined && typeof v !== 'boolean') acc.add(String(v));
    return acc;
  };
  const envValues = (text) => new Set(text.split('\n').map((l) => l.match(/^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean));
  const json = (text) => { try { return leaves(JSON.parse(text), new Set()); } catch { return new Set(); } };
  const known = new Set([...envValues(tracked.get('sandbox.env.example') ?? ''), ...json(tracked.get('config/example.json') ?? '{}')]);
  for (const dir of dirs) {
    for (const [file, read] of [['sandbox.env', envValues], [path.join('config', 'sandbox.json'), json]]) {
      const p = path.join(dir, file);
      if (!fs.existsSync(p)) continue;
      for (const v of read(fs.readFileSync(p, 'utf8'))) if (v.length >= 6 && !known.has(v)) values.add(v);
    }
  }
  return values;
}

/** The names and addresses of every author and committer of the repository and of its git config (local parts too). */
function identities(repo) {
  const words = new Set();
  const lines = git(['log', '--all', '--format=%an%n%ae%n%cn%n%ce'], repo).toString().split('\n');
  for (const key of ['user.name', 'user.email']) {
    const r = spawnSync('git', ['config', key], { cwd: repo });
    if (r.status === 0) lines.push(String(r.stdout));
  }
  for (const raw of lines) {
    const w = raw.trim();
    if (w.length < 4 || /noreply/i.test(w) || FORGE_NAMES.has(w.toLowerCase())) continue;
    words.add(w);
    if (w.includes('@') && w.split('@')[0].length >= 4) words.add(w.split('@')[0]);
  }
  if (words.size === 0) return null;
  const esc = [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\w.-])(?:${esc.join('|')})(?![\\w-])`, 'i');
}

/** Hits as { path, line, name }; never the matched text. */
export function scan(files, { identity = null, values = new Set() } = {}) {
  const hits = [];
  for (const f of files) {
    if (f.mode === '120000') {
      // A symlink's content is its target. Line 0 names the entry itself.
      const t = f.data.toString();
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(f.path), t));
      if (path.posix.isAbsolute(t) || rel === '..' || rel.startsWith('../')) hits.push({ path: f.path, line: 0, name: 'symlink-out' });
    }
    const binary = f.data.subarray(0, 8192).includes(0);
    const text = f.data.toString(binary ? 'latin1' : 'utf8');
    text.split('\n').forEach((line, i) => {
      const hit = (name) => hits.push({ path: f.path, line: i + 1, name });
      for (const [name, rx] of SECRET_PATTERNS) if (rx.test(line)) hit(name);
      if (binary) return;
      if ([...line.matchAll(ACCOUNT)].some((m) => !obviousTestNumber(m[0]))) hit('account-id');
      if ([...line.matchAll(ZONE)].some((m) => !PLACEHOLDER_ZONES.has(m[0]) && !m[0].endsWith('EXAMPLE'))) hit('hosted-zone-id');
      if (!MAIL_FILES.has(f.path) && MAIL.test(line)) hit('amazon-mail');
      if (identity && identity.test(line)) hit('owner-identity');
      for (const v of values) if (line.includes(v)) { hit('local-value'); break; }
      if (!SELF.has(f.path)) for (const [name, rx] of WORD_PATTERNS) if (rx.test(line)) hit(name);
    });
  }
  return hits;
}

const LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

/** The checks of step 3: a list of failures. */
export function checks(files, allPaths) {
  const failed = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  const readme = byPath.get('README.md')?.data.toString() ?? '';
  for (const id of ['LGPL-3.0', 'AGPL-3.0']) if (!readme.includes(id)) failed.push(`README.md does not name ${id} for the software the deployment installs`);
  const licence = byPath.get('LICENSE.md');
  if (!licence) failed.push('LICENSE.md is missing');
  else if (licence.id !== LICENCE_BLOB) failed.push(`LICENSE.md is not the MIT-0 text of blob ${LICENCE_BLOB}`);
  const scripts = allPaths.filter((p) => /\.(?:sh|py)$/.test(p));
  if (scripts.length) failed.push(`${scripts.length} tracked shell or Python files (git ls-files '*.sh' '*.py' must print nothing): ${scripts.slice(0, 5).join(', ')}`);
  const dirs = new Set();
  for (const p of byPath.keys()) for (let d = path.posix.dirname(p); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  for (const f of files) {
    if (!f.path.toLowerCase().endsWith('.md')) continue;
    f.data.toString().split('\n').forEach((line, i) => {
      for (const m of line.matchAll(LINK)) {
        const t = m[1].split('#')[0].split('?')[0];
        if (!t || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) || t.startsWith('//')) continue;
        const rel = path.posix.normalize(t.startsWith('/') ? t.slice(1) : path.posix.join(path.posix.dirname(f.path), t)).replace(/\/$/, '');
        if (rel !== '.' && !byPath.has(rel) && !dirs.has(rel)) failed.push(`${f.path}:${i + 1}: link to ${t} reaches no exported file`);
      }
    });
  }
  return failed;
}

/** The real path of p, also when p or its parents do not exist yet. */
function realish(p) {
  const abs = path.resolve(p);
  let head = abs;
  const rest = [];
  while (!fs.existsSync(head)) { rest.unshift(path.basename(head)); head = path.dirname(head); }
  return path.join(fs.realpathSync(head), ...rest);
}

const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

function parseArgs(argv) {
  const opts = { ref: 'HEAD', out: null, initRepo: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' || a === '--ref') {
      if (!argv[i + 1]) throw new Refusal(`${a} needs a value`);
      opts[a.slice(2)] = argv[(i += 1)];
    } else if (a === '--init-repo') opts.initRepo = true;
    else throw new Refusal(`unknown argument ${a}; usage: node tools/public-export.mjs --out <dir> [--ref <tag or commit>] [--init-repo]`);
  }
  if (!opts.out) throw new Refusal('--out <dir> is required: a new or empty directory outside the repository');
  return opts;
}

/** The message of the one commit of --init-repo: a release for a final tag v<x.y.z>, a release candidate for anything else (an -rc tag, a commit). */
export function commitMessage(name) {
  return `Initial public release ${/^v\d+\.\d+\.\d+$/.test(name) ? '' : 'candidate '}from ${name}`;
}

export function main(argv, cwd = process.cwd()) {
  const opts = parseArgs(argv);
  const repo = fs.realpathSync(git(['rev-parse', '--show-toplevel'], cwd).toString().trim());
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo).toString().trim();
  const roots = [...new Set([repo, fs.realpathSync(path.dirname(common))])];
  const out = realish(opts.out);
  for (const r of roots) if (inside(out, r) || inside(r, out)) throw new Refusal(`--out ${out} lies inside the repository ${r} or holds it; choose a directory outside it`);
  if (fs.existsSync(out) && (!fs.statSync(out).isDirectory() || fs.readdirSync(out).length > 0)) throw new Refusal(`--out ${out} is not an empty directory`);

  const sha = git(['rev-parse', '--verify', '--quiet', `${opts.ref}^{commit}`], repo).toString().trim();
  const tags = git(['tag', '--points-at', sha, '--sort=-v:refname'], repo).toString().split('\n').filter(Boolean);
  const name = tags.includes(opts.ref) ? opts.ref : tags[0] ?? sha;
  const all = readTree(repo, sha);
  const files = all.filter((f) => !excluded(f.path));
  readBlobs(repo, files);
  const examples = all.filter((f) => f.path === 'sandbox.env.example' || f.path === 'config/example.json');
  readBlobs(repo, examples);

  fs.mkdirSync(out, { recursive: true });
  for (const f of files) {
    const dst = destination(out, f.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    // 'wx' (O_EXCL) never opens an existing entry, a symlink included: two tree paths that meet at one file through a
    // symlink of the export (`c` -> outside, `d` -> `.`, then `d/c`) end here instead of writing through the link.
    try {
      if (f.mode === '120000') fs.symlinkSync(f.data.toString(), dst);
      else fs.writeFileSync(dst, f.data, { mode: f.mode === '100755' ? 0o755 : 0o644, flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      throw new Refusal(`tree path ${JSON.stringify(f.path)} meets an entry the export already wrote; the export stops here`);
    }
  }
  const log = [`exported ${files.length} of ${all.length} tracked files of ${name} (${sha}) to ${out}`];
  for (const e of EXCLUDED) log.push(`excluded ${e.path}: ${all.filter((f) => excluded(f.path) === e).length} files -- ${e.reason}`);

  const values = localValues(roots, new Map(examples.map((f) => [f.path, f.data.toString()])));
  const hits = scan(files, { identity: identities(repo), values });
  log.push(`leak scan: ${hits.length} hits in ${new Set(hits.map((h) => h.path)).size} files (${values.size} values of the git-ignored stage files compared, none printed)`);
  for (const h of hits.slice(0, 200)) log.push(`  ${h.path}:${h.line}: ${h.name}`);
  if (hits.length > 200) log.push(`  ... ${hits.length - 200} more`);
  const failed = checks(files, all.map((f) => f.path));
  log.push(`checks: ${failed.length === 0 ? 'all passed' : `${failed.length} failed`} (README licences, LICENSE.md MIT-0 unchanged, no *.sh or *.py, relative links)`);
  for (const f of failed) log.push(`  ${f}`);

  if (hits.length === 0 && failed.length === 0 && opts.initRepo) {
    git(['init', '-q', '--template=', '-b', 'main'], out);
    git(['add', '-A'], out);
    // git() drops every GIT_* variable, and author.* and committer.* outrank user.*, so all three are set for this
    // one commit. No git config is written.
    const who = ['user', 'author', 'committer'].flatMap((k) => ['-c', `${k}.name=${NEUTRAL.name}`, '-c', `${k}.email=${NEUTRAL.email}`]);
    git([...who, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', commitMessage(name)], out);
    const count = git(['rev-list', '--count', 'HEAD'], out).toString().trim();
    const remotes = git(['remote'], out).toString().trim();
    log.push(`init-repo: ${out} holds ${count} commit (${git(['rev-parse', 'HEAD'], out).toString().trim()}), remotes: ${remotes || 'none'}; nothing was pushed`);
  } else if (opts.initRepo) log.push('init-repo: skipped, the export has hits or failed checks');
  return { code: hits.length === 0 && failed.length === 0 ? 0 : 1, log };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  try {
    const { code, log } = main(process.argv.slice(2));
    for (const l of log) console.log(l);
    process.exitCode = code;
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    console.error(`public-export: ${e.message}`);
    process.exitCode = 2;
  }
}
