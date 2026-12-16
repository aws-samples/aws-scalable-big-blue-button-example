// Tests for tools/public-export.mjs (landing PUB1, the owner's question of 2026-12-08): the export of a fixture
// repository, its refusals, the leak scan (hits named, matched text never printed) and the one-commit repository.
// The leak samples are built at run time, so that no line of this file is itself a key, a token or an account number.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXCLUDED, NEUTRAL, commitMessage, destination, obviousTestNumber } from '../public-export.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOL = path.join(REPO, 'tools', 'public-export.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const run = (cwd, ...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd, env, encoding: 'utf8' });
const gitIn = (cwd, input, ...args) => {
  const r = spawnSync('git', args, { cwd, env, input, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** Every temp folder a test makes; removed when the file's tests end. */
const temps = [];
const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });
// The file name the publication tool's scan reads as agent material, joined at run time.
const DONE = ['DONE', 'md'].join('.');

const ACCOUNT = ['3847', '2910', '5638'].join('');
const KEY_ID = 'AKIA' + 'QZ'.repeat(8);
const TOKEN_VALUE = 'tok' + 'en-Vq7'.repeat(4);

/** A repository with the files a public tree needs, the paths EXCLUDED names, and the given extra files ({ link } is a symlink). */
function fixture(extra = {}) {
  const dir = tmp('pubexp-');
  const files = {
    'README.md': '# Sample\n\nInstalls BigBlueButton (LGPL-3.0) and Scalelite (AGPL-3.0). See [the licence](LICENSE.md) and [code](src/).\n',
    'LICENSE.md': fs.readFileSync(path.join(REPO, 'LICENSE.md')),
    'src/app.ts': 'export const account = "123456789012";\nexport const zone = "Z0123456789EXAMPLE";\n',
    'sandbox.env.example': 'AWS_REGION=eu-central-1\n',
    '.gitignore': 'sandbox.env\nconfig/sandbox.json\n',
    '.kiro/steering/project.md': 'internal\n',
    'docs/security/README.md': 'internal\n',
    '.threatmodel/model.md': 'internal\n',
    [DONE]: 'internal\n',
    ...extra,
  };
  for (const [p, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    if (typeof data.link === 'string') fs.symlinkSync(data.link, path.join(dir, p));
    else fs.writeFileSync(path.join(dir, p), data);
  }
  git(dir, 'init', '-q', '--template=', '-b', 'main');
  git(dir, 'config', 'user.name', 'fixture-author');
  git(dir, 'config', 'user.email', 'fixture-author@example.com');
  git(dir, 'add', '-A');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture');
  git(dir, 'tag', 'v1.0.0');
  return dir;
}
const outDir = () => path.join(tmp('pubexp-out-'), 'tree');

test('a clean tree: exported without the internal paths, one commit by the neutral author, no remote', () => {
  const repo = fixture();
  const out = outDir();
  // A global git config whose author.* and committer.* would outrank user.*: the commit must not take any of them.
  const home = tmp('pubexp-home-');
  fs.writeFileSync(path.join(home, '.gitconfig'), ['user', 'author', 'committer'].map((k) => `[${k}]\n\tname = ${k}-person\n\temail = ${k}-person@example.com\n`).join(''));
  const r = spawnSync(process.execPath, [TOOL, '--ref', 'v1.0.0', '--out', out, '--init-repo'], { cwd: repo, env: { ...env, HOME: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /exported 5 of 9 tracked files of v1\.0\.0/);
  assert.match(r.stdout, /leak scan: 0 hits/);
  assert.match(r.stdout, /checks: all passed/);
  for (const p of ['.kiro', 'docs', '.threatmodel', DONE]) assert.equal(fs.existsSync(path.join(out, p)), false, p);
  assert.equal(fs.readFileSync(path.join(out, 'src/app.ts'), 'utf8'), fs.readFileSync(path.join(repo, 'src/app.ts'), 'utf8'));
  assert.equal(git(out, 'rev-list', '--count', 'HEAD'), '1');
  assert.equal(git(out, 'remote'), '');
  const neutral = `${NEUTRAL.name} <${NEUTRAL.email}>`;
  assert.equal(neutral, 'Project Maintainers <noreply@example.invalid>');
  assert.equal(git(out, 'log', '-1', '--format=%s|%an <%ae>|%cn <%ce>'), `Initial public release from v1.0.0|${neutral}|${neutral}`);
  assert.equal(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8').includes('Project'), false);
  assert.equal(git(out, 'status', '--porcelain'), '');
});

test('the commit message: a release for a final tag, a release candidate for an -rc tag or a commit', () => {
  assert.equal(commitMessage('v8.0.0'), 'Initial public release from v8.0.0');
  assert.equal(commitMessage('v8.0.0-rc.7'), 'Initial public release candidate from v8.0.0-rc.7');
  assert.equal(commitMessage('0123456789abcdef0123456789abcdef01234567'), 'Initial public release candidate from 0123456789abcdef0123456789abcdef01234567');
  const repo = fixture();
  git(repo, 'tag', 'v1.0.1-rc.1');
  const out = outDir();
  const r = run(repo, '--ref', 'v1.0.1-rc.1', '--out', out, '--init-repo');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(out, 'log', '-1', '--format=%s'), 'Initial public release candidate from v1.0.1-rc.1');
});

test('the working copy is not exported: an uncommitted change stays out', () => {
  const repo = fixture();
  fs.writeFileSync(path.join(repo, 'src/app.ts'), 'changed\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
  const out = outDir();
  assert.equal(run(repo, '--out', out).status, 0);
  assert.notEqual(fs.readFileSync(path.join(out, 'src/app.ts'), 'utf8'), 'changed\n');
  assert.equal(fs.existsSync(path.join(out, 'untracked.txt')), false);
});

test('refusals: a non-empty --out, an --out inside the repository, no --out, an unknown ref', () => {
  const repo = fixture();
  const full = tmp('pubexp-full-');
  fs.writeFileSync(path.join(full, 'x'), 'x');
  for (const args of [['--out', full], ['--out', path.join(repo, 'export')], ['--out', path.dirname(repo)], [], ['--out', outDir(), '--ref', 'v9.9.9']]) {
    const r = run(repo, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  }
  assert.equal(fs.existsSync(path.join(repo, 'export')), false);
});

test('leaks: each pattern is named with file and line, the matched text is never printed, no repository is made', () => {
  const repo = fixture({
    'src/leak.txt': [
      `arn:aws:iam::${ACCOUNT}:role/x`,
      `id ${KEY_ID}`,
      ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
      `zone ${'Z' + '9QX'.repeat(5)}`,
      `clone ${['gitlab', 'aws', 'dev'].join('.')}:team/repo`,
      `run the ${'Isen' + 'gard'} check`,
      'written by fixture-author',
      `token ${TOKEN_VALUE}`,
      `mail someone@${'amazon'}.com`,
    ].join('\n') + '\n',
  });
  fs.writeFileSync(path.join(repo, 'sandbox.env'), `AWS_REGION=eu-central-1\nDOCKERHUB_TOKEN=${TOKEN_VALUE}\n`);
  const out = outDir();
  const r = run(repo, '--out', out, '--init-repo');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const names = ['account-id', 'token', 'private-key', 'hosted-zone-id', 'internal-host', 'internal-tool', 'owner-identity', 'local-value', 'amazon-mail'];
  names.forEach((name, i) => assert.match(r.stdout, new RegExp(`src/leak\\.txt:${i + 1}: ${name}\\b`), name));
  assert.match(r.stdout, /leak scan: 9 hits in 1 files \(1 values of the git-ignored stage files compared, none printed\)/);
  for (const secret of [ACCOUNT, KEY_ID, TOKEN_VALUE]) assert.equal(r.stdout.includes(secret) || r.stderr.includes(secret), false);
  assert.match(r.stdout, /init-repo: skipped/);
  assert.equal(fs.existsSync(path.join(out, '.git')), false);
});

test('checks: README without AGPL-3.0, a changed LICENSE.md, a tracked shell script, a link to an excluded file', () => {
  const repo = fixture({
    'README.md': '# Sample\n\nLGPL-3.0 only. Read [the review](docs/security/README.md).\n',
    'LICENSE.md': 'MIT\n',
    'tools/run.sh': 'echo\n',
  });
  const r = run(repo, '--out', outDir());
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /checks: 4 failed/);
  assert.match(r.stdout, /README\.md does not name AGPL-3\.0/);
  assert.match(r.stdout, /LICENSE\.md is not the MIT-0 text/);
  assert.match(r.stdout, /1 tracked shell or Python files/);
  assert.match(r.stdout, /README\.md:3: link to docs\/security\/README\.md reaches no exported file/);
});

test('obvious test numbers pass, a number shaped like a real account does not', () => {
  // Six digits and six digits, joined at run time.
  const shapes = [['123456', '789012'], ['000000', '000001'], ['111111', '111111'], ['234567', '890123'], ['987654', '321098'], ['123456', '654321'], ['121212', '121212'], ['111122', '223333'], ['170000', '000000']];
  for (const n of shapes.map((s) => s.join(''))) {
    assert.equal(obviousTestNumber(n), true, n);
  }
  assert.equal(obviousTestNumber(ACCOUNT), false);
});

test('every EXCLUDED entry names a tracked path of this repository and gives a reason', () => {
  const tracked = git(REPO, 'ls-files').split('\n');
  for (const e of EXCLUDED) {
    assert.ok(e.reason.length > 20, e.path);
    assert.ok(tracked.some((p) => (e.path.endsWith('/') ? p.startsWith(e.path) : p === e.path)), `${e.path} matches no tracked file`);
  }
});

test('the main working copy is refused as --out when the tool runs from a worktree of it', () => {
  const repo = fixture();
  const wt = path.join(tmp('pubexp-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '--detach', wt, 'v1.0.0');
  try {
    for (const out of [path.join(repo, 'export'), path.join(wt, 'export')]) {
      const r = run(wt, '--out', out);
      assert.equal(r.status, 2, `${out}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /lies inside the repository/);
      assert.equal(fs.existsSync(out), false, out);
    }
  } finally {
    git(repo, 'worktree', 'remove', '--force', wt);
  }
});

/** A commit of a crafted tree: `top` holds a tree with one file x under the given name, beside README.md. */
function craftedCommit(repo, name) {
  const blob = gitIn(repo, 'x\n', 'hash-object', '-w', '--stdin');
  const sub = gitIn(repo, `100644 blob ${blob}\tx\n`, 'mktree');
  const readme = git(repo, 'rev-parse', 'HEAD:README.md');
  const tree = gitIn(repo, `100644 blob ${readme}\tREADME.md\n040000 tree ${sub}\t${name}\n`, 'mktree');
  return git(repo, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', `crafted ${name}`);
}

test('a tree path with an empty, ".", ".." or ".git" segment is refused before anything is written', () => {
  const repo = fixture();
  for (const name of ['..', '.', '.git', '.GIT', '']) {
    const parent = tmp('pubexp-dot-');
    const out = path.join(parent, 'tree');
    const r = run(repo, '--ref', craftedCommit(repo, name), '--out', out);
    assert.equal(r.status, 2, `[${name}]: ${r.stdout}${r.stderr}`);
    // git ls-tree itself refuses an empty name; the tool's own guard refuses the others.
    const why = name === '' ? /empty filename in tree entry/ : /has an empty, "\.", "\.\." or "\.git" segment; nothing was written/;
    assert.match(r.stderr, why, `[${name}]`);
    assert.deepEqual(fs.readdirSync(parent), [], `[${name}]`);
  }
});

test('no file is written through a symlink of the export, nor outside --out', () => {
  const repo = fixture();
  const outside = tmp('pubexp-outside-');
  const link = gitIn(repo, outside, 'hash-object', '-w', '--stdin');
  const blob = gitIn(repo, 'x\n', 'hash-object', '-w', '--stdin');
  const sub = gitIn(repo, `100644 blob ${blob}\tx\n`, 'mktree');
  // Two entries named a: the symlink is written first, then a/x would go through it.
  const tree = gitIn(repo, `120000 blob ${link}\ta\n040000 tree ${sub}\ta\n`, 'mktree');
  const commit = git(repo, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'crafted link');
  const r = run(repo, '--ref', commit, '--out', outDir());
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /tree path "a\/x" would be written outside --out/);
  assert.deepEqual(fs.readdirSync(outside), []);
  const out = fs.realpathSync(tmp('pubexp-dest-'));
  assert.throws(() => destination(out, '../x'), /would be written outside --out/);
  assert.equal(destination(out, 'a/b/x'), path.join(out, 'a', 'b', 'x'));
});

test('a tree path that occurs twice is refused before anything is written, symlink first or file first', () => {
  const repo = fixture();
  const outside = tmp('pubexp-outside-');
  const link = gitIn(repo, path.join(outside, 'victim'), 'hash-object', '-w', '--stdin');
  const blob = gitIn(repo, 'hello\n', 'hash-object', '-w', '--stdin');
  const readme = git(repo, 'rev-parse', 'HEAD:README.md');
  // git mktree keeps the order of two entries with one name; git fsck calls such a tree duplicateEntries.
  for (const [order, entries] of [['symlink first', [`120000 blob ${link}`, `100644 blob ${blob}`]], ['file first', [`100644 blob ${blob}`, `120000 blob ${link}`]]]) {
    const tree = gitIn(repo, `100644 blob ${readme}\tREADME.md\n${entries.map((e) => `${e}\ta\n`).join('')}`, 'mktree');
    const commit = git(repo, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', `duplicate a, ${order}`);
    const parent = tmp('pubexp-dup-');
    const r = run(repo, '--ref', commit, '--out', path.join(parent, 'tree'));
    assert.equal(r.status, 2, `${order}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /tree path "a" occurs twice in the tree; nothing was written/, order);
    assert.deepEqual(fs.readdirSync(parent), [], order);
    assert.deepEqual(fs.readdirSync(outside), [], order);
  }
});

test('a file is never written over an entry the export already wrote, also when another path leads there', () => {
  const repo = fixture();
  const outside = tmp('pubexp-outside-');
  const toOutside = gitIn(repo, path.join(outside, 'victim'), 'hash-object', '-w', '--stdin');
  const toSelf = gitIn(repo, '.', 'hash-object', '-w', '--stdin');
  const blob = gitIn(repo, 'hello\n', 'hash-object', '-w', '--stdin');
  const sub = gitIn(repo, `100644 blob ${blob}\tc\n`, 'mktree');
  // No path occurs twice: c is a link out, d a link to the export's top, and d/c lands on c through d.
  const tree = gitIn(repo, `120000 blob ${toOutside}\tc\n120000 blob ${toSelf}\td\n040000 tree ${sub}\td\n`, 'mktree');
  const commit = git(repo, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'crafted d/c');
  const r = run(repo, '--ref', commit, '--out', outDir());
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /tree path "d\/c" meets an entry the export already wrote; the export stops here/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('the capitalised internal sign-in word and the done-list file name are leak hits, the time zone is not', () => {
  // Both words are joined at run time, so that this file holds neither.
  const signIn = 'Mid' + 'way';
  const repo = fixture({ 'src/words.txt': `sign in with ${signIn} first\nthe list is in ${DONE}\nzone Pacific/${signIn}\n` });
  const r = run(repo, '--out', outDir());
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /leak scan: 2 hits in 1 files/);
  assert.match(r.stdout, /src\/words\.txt:1: internal-tool\b/);
  assert.match(r.stdout, /src\/words\.txt:2: agent-material\b/);
  assert.doesNotMatch(r.stdout, /src\/words\.txt:3:/);
});

test('a tracked symlink that leaves the export is a symlink-out hit, one inside it is not', () => {
  const repo = fixture({
    'abs-link': { link: '/etc/hostname' },
    'src/up-link': { link: '../../outside.txt' },
    'src/readme-link': { link: '../README.md' },
    'same-dir-link': { link: 'src/app.ts' },
  });
  const r = run(repo, '--out', outDir());
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /leak scan: 2 hits in 2 files/);
  assert.match(r.stdout, /abs-link:0: symlink-out/);
  assert.match(r.stdout, /src\/up-link:0: symlink-out/);
  assert.doesNotMatch(r.stdout, /(?:readme|same-dir)-link/);
});
