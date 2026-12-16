import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * assets/bbb-host/recording-handoff.rb (recording.offHost, landing S1-06b) under the system Ruby against a temporary
 * directory that stands in for raw/, status/handoff/ and the EFS mount /mnt/handoff. A preloaded stand-in makes
 * FileUtils.cp_r fail on the attempts STUB_FAIL_ATTEMPTS names, after copying one file (a partial copy). Needs ruby on
 * PATH (the CI job installs it).
 */

const SCRIPT = fileURLToPath(new URL('../../assets/bbb-host/recording-handoff.rb', import.meta.url));
const ID = `${'0123456789abcdef'.repeat(2)}01234567-1764000000000`;

const STUB = `
require 'fileutils'
module FailingCopy
  def cp_r(src, dest, **opts)
    $copies = ($copies || 0) + 1
    sleep(Float(ENV['STUB_HANG'])) if ENV['STUB_HANG']
    sleep(Float(ENV['STUB_SLOW'])) if ENV['STUB_SLOW']
    Process.kill('KILL', Process.pid) if ENV['STUB_KILL']
    exit!(Integer(ENV['STUB_EXIT'])) if ENV['STUB_EXIT']
    if ENV['STUB_FAIL_ATTEMPTS'].to_s.split(',').include?($copies.to_s)
      FileUtils.mkdir_p(dest)
      File.write(File.join(dest, 'partial'), 'x')
      FileUtils.mkdir_p(File.join(ENV.fetch('HANDOFF_DIR'), 'ready', File.basename(src))) if ENV['STUB_RACE']
      raise Errno::EIO, 'stand-in for a failed NFS write'
    end
    super
  end
end
FileUtils.singleton_class.prepend(FailingCopy)
module HangingMkdir
  def mkdir_p(list, **opts)
    sleep(60) if ENV['STUB_HANG_MKDIR'] && Array(list).any? { |d| d.to_s.end_with?('norecord') }
    super
  end
end
FileUtils.singleton_class.prepend(HangingMkdir)
module LateKill
  def kill(sig, *pids)
    return 1 if ENV['STUB_NO_KILL'] && pids != [Process.pid]
    # The child ends with 0 between the parent's last look and its KILL: the KILL waits until the child is a zombie.
    100.times { File.read("/proc/#{pids[0]}/stat").split[2] == 'Z' ? break : sleep(0.05) } if ENV['STUB_END_BEFORE_KILL']
    super
  end
end
Process.singleton_class.prepend(LateKill)
# A link at <id>.fail.<pid>: STUB_TMP_LINK symlink or hardlink to STUB_TMP_TARGET, there before write_fail starts
# (STUB_TMP_AT mkdir: when it creates the status directory) or put there after the removal, at the write (STUB_TMP_AT write).
module TmpLink
  def plant(at)
    return unless ENV['STUB_TMP_AT'] == at

    path = File.join(ENV.fetch('HANDOFF_STATUS_DIR'), "#{ENV.fetch('STUB_TMP_ID')}.fail.#{Process.pid}")
    return if File.symlink?(path) || File.exist?(path)

    ENV['STUB_TMP_LINK'] == 'symlink' ? File.symlink(ENV.fetch('STUB_TMP_TARGET'), path) : File.link(ENV.fetch('STUB_TMP_TARGET'), path)
  end
end
FileUtils.singleton_class.prepend(Module.new do
  include TmpLink
  def mkdir_p(list, **opts)
    super.tap { plant('mkdir') if Array(list) == [ENV['HANDOFF_STATUS_DIR']] }
  end
end)
File.singleton_class.prepend(Module.new do
  include TmpLink
  def write(path, *args, **opts)
    plant('write') if path.to_s.end_with?(".fail.#{Process.pid}")
    super
  end
end)
`;

let dir: string;
let raw: string;
let target: string;
let status: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-handoff-'));
  raw = path.join(dir, 'raw');
  target = path.join(dir, 'handoff');
  status = path.join(dir, 'status', 'handoff');
  fs.writeFileSync(path.join(dir, 'stub.rb'), STUB);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** raw/<id> as archive and sanity leave it: events.xml and a nested directory. */
function archived(id = ID) {
  fs.mkdirSync(path.join(raw, id, 'audio'), { recursive: true });
  fs.writeFileSync(path.join(raw, id, 'events.xml'), '<recording meeting_id="secret-marker"/>\n');
  fs.writeFileSync(path.join(raw, id, 'audio', 'audio.opus'), Buffer.alloc(4096, 7));
}

function handoff(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync('ruby', ['-r', path.join(dir, 'stub.rb'), SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HANDOFF_RAW_DIR: raw, HANDOFF_DIR: target, HANDOFF_STATUS_DIR: status, HANDOFF_WAIT_SECONDS: '0', ...env },
  });
  if (run.error) throw run.error;
  return { status: run.status, lines: run.stdout.split('\n').filter(Boolean), stderr: run.stderr };
}

/** Every file below `root`, relative, with its content. */
function tree(root: string): Record<string, string> {
  if (!fs.existsSync(root)) return {};
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => fs.statSync(path.join(root, f)).isFile()).sort()
    .map((f) => [f, fs.readFileSync(path.join(root, f)).toString('base64')]));
}

test('copies raw/<id> and renames it to ready/<id>; nothing stays in tmp/, no .fail', () => {
  archived();
  const run = handoff(['-m', ID]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(tree(path.join(target, 'ready', ID)), tree(path.join(raw, ID)));
  assert.equal(Object.keys(tree(path.join(target, 'ready', ID))).length, 2);
  assert.deepEqual(fs.readdirSync(path.join(target, 'tmp')), []);
  assert.equal(fs.existsSync(path.join(status, `${ID}.fail`)), false);
  assert.deepEqual(run.lines, [`recording-handoff: ${ID} handed off to ${path.join(target, 'ready', ID)}`]);
  // raw/<id> stays on the host: the chain on the host keeps its own copy until the host goes.
  assert.equal(fs.existsSync(path.join(raw, ID, 'events.xml')), true);
});

test('a second run copies nothing: ready/, queued/ or done/ already hold the recording', () => {
  archived();
  assert.equal(handoff(['-m', ID]).status, 0);
  fs.writeFileSync(path.join(target, 'ready', ID, 'events.xml'), 'changed after the hand-off');
  const again = handoff(['-m', ID]);
  assert.equal(again.status, 0);
  assert.deepEqual(again.lines, [`recording-handoff: ${ID} is handed off already`]);
  assert.equal(fs.readFileSync(path.join(target, 'ready', ID, 'events.xml'), 'utf8'), 'changed after the hand-off');
  for (const stage of ['queued', 'done']) {
    fs.rmSync(path.join(target, 'ready'), { recursive: true, force: true });
    fs.rmSync(path.join(target, 'queued'), { recursive: true, force: true });
    fs.mkdirSync(path.join(target, stage, ID), { recursive: true });
    const run = handoff(['-m', ID]);
    assert.equal(run.status, 0);
    assert.equal(fs.existsSync(path.join(target, 'ready', ID)), false, stage);
  }
});

test('a partial copy another run left in tmp/ stays as it is', () => {
  archived();
  for (const name of [ID, `${ID}.1.1`]) {
    fs.mkdirSync(path.join(target, 'tmp', name), { recursive: true });
    fs.writeFileSync(path.join(target, 'tmp', name, 'partial'), 'left by a host that went');
  }
  const before = tree(path.join(target, 'tmp'));
  assert.equal(handoff(['-m', ID]).status, 0);
  assert.deepEqual(tree(path.join(target, 'tmp')), before);
  assert.deepEqual(tree(path.join(target, 'ready', ID)), tree(path.join(raw, ID)));
});

test('a failed attempt is tried again; its partial copy goes, the next attempt hands off', () => {
  archived();
  const run = handoff(['-m', ID], { STUB_FAIL_ATTEMPTS: '1' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.lines, [
    `recording-handoff: ${ID}: attempt 1 of 3 failed: Errno::EIO: Input/output error - stand-in for a failed NFS write`,
    `recording-handoff: ${ID} handed off to ${path.join(target, 'ready', ID)}`,
  ]);
  assert.deepEqual(fs.readdirSync(path.join(target, 'tmp')), []);
  assert.deepEqual(tree(path.join(target, 'ready', ID)), tree(path.join(raw, ID)));
});

test('after every attempt failed: status/handoff/<id>.fail, exit 1, no ready/<id>; a later run that succeeds removes the .fail', () => {
  archived();
  const run = handoff(['-m', ID], { STUB_FAIL_ATTEMPTS: '1,2,3' });
  assert.equal(run.status, 1);
  assert.equal(run.lines.filter((l) => / attempt \d of 3 failed: /.test(l)).length, 3);
  assert.equal(run.lines.at(-1), `recording-handoff: ${ID}: not handed off after 3 attempts; run rap-enqueue.rb sanity ${ID} to try again`);
  assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 3 attempts, last: Errno::EIO: /);
  assert.equal(fs.existsSync(path.join(target, 'ready', ID)), false);
  assert.deepEqual(fs.readdirSync(path.join(target, 'tmp')), []);
  assert.equal(handoff(['-m', ID]).status, 0);
  assert.equal(fs.existsSync(path.join(status, `${ID}.fail`)), false);
});

test('a hand-off that hangs (EFS) is stopped at HANDOFF_TIMEOUT_SECONDS: .fail, exit 1, the chain goes on (landing S1-06f)', () => {
  archived();
  const started = Date.now();
  const run = handoff(['-m', ID], { STUB_HANG: '60', HANDOFF_TIMEOUT_SECONDS: '1' });
  assert.equal(run.status, 1, run.stderr);
  assert.ok(Date.now() - started < 10_000, 'returned long before the hanging copy would end');
  assert.equal(run.lines.at(-1), `recording-handoff: ${ID}: no hand-off within 1 s, stopped; run rap-enqueue.rb sanity ${ID} to try again`);
  assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ no hand-off within 1 s, stopped\n$/);
  assert.equal(fs.existsSync(path.join(target, 'ready', ID)), false);
});

// Landing S1-06h (S1-06g-verify, bad news 4): the parent polls every 0.2 s and kills at the first poll past the
// deadline. A child that ended with 0 between that poll and the KILL handed off; it got a false .fail before.
test('a child that ends with 0 just before the deadline\'s KILL: exit 0, no .fail (landing S1-06h)', () => {
  archived();
  const run = handoff(['-m', ID], { STUB_SLOW: '1', STUB_END_BEFORE_KILL: '1', HANDOFF_TIMEOUT_SECONDS: '0.3' });
  assert.equal(run.status, 0, run.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(status, `${ID}.fail`)), false);
  assert.deepEqual(tree(path.join(target, 'ready', ID)), tree(path.join(raw, ID)));
  assert.deepEqual(run.lines, [`recording-handoff: ${ID} handed off to ${path.join(target, 'ready', ID)}`]);
});

test('a child the KILL does not end (stuck in NFS) is waited for 1 s at most: .fail, exit 1 (landing S1-06h)', () => {
  archived();
  const out = path.join(dir, 'out.log');
  const fd = fs.openSync(out, 'w');
  const started = Date.now();
  // Output to a file: the run returns when the parent ends, not when the child that outlives it closes a pipe.
  const run = spawnSync('ruby', ['-r', path.join(dir, 'stub.rb'), SCRIPT, '-m', ID], {
    stdio: ['ignore', fd, fd],
    env: { PATH: process.env.PATH, HANDOFF_RAW_DIR: raw, HANDOFF_DIR: target, HANDOFF_STATUS_DIR: status, STUB_HANG: '5', STUB_EXIT: '3', STUB_NO_KILL: '1', HANDOFF_TIMEOUT_SECONDS: '1' },
  });
  const took = Date.now() - started;
  fs.closeSync(fd);
  assert.equal(run.status, 1);
  assert.ok(took < 4000, `the parent ended after ${took} ms, before the child (5 s)`);
  assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), /Z no hand-off within 1 s, stopped\n$/);
  // The child ends with 3 at 5 s and writes nothing; let it go before the directory does.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, 5500 - took));
});

// Landing S1-06i (S1-06h-verify, bad news 6a): a child that ended with 1 and its own .fail between the parent's last
// look and the KILL got that .fail overwritten with the deadline's line: its reason was lost, and the new mtime gave a
// second failure line.
test('a child that ends with 1 and its own .fail just before the deadline\'s KILL keeps its reason (landing S1-06i)', () => {
  archived();
  const run = handoff(['-m', ID], { STUB_SLOW: '0.5', STUB_FAIL_ATTEMPTS: '1,2,3', STUB_END_BEFORE_KILL: '1', HANDOFF_TIMEOUT_SECONDS: '0.3' });
  assert.equal(run.status, 1);
  assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 3 attempts, last: Errno::EIO: /);
  assert.equal(run.lines.at(-1), `recording-handoff: ${ID}: not handed off after 3 attempts; run rap-enqueue.rb sanity ${ID} to try again`);
  assert.equal(run.lines.filter((l) => l.includes('no hand-off within')).length, 0);
});

test('a child that ends in error without a .fail just before the deadline\'s KILL gets the deadline\'s .fail (landing S1-06i)', () => {
  archived();
  const run = handoff(['-m', ID], { STUB_SLOW: '0.5', STUB_EXIT: '3', STUB_END_BEFORE_KILL: '1', HANDOFF_TIMEOUT_SECONDS: '0.3' });
  assert.equal(run.status, 1);
  assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), /Z no hand-off within 0 s, stopped\n$/);
  assert.equal(run.lines.at(-1), `recording-handoff: ${ID}: no hand-off within 0 s, stopped; run rap-enqueue.rb sanity ${ID} to try again`);
});

test('the deadline is 1800 s unless HANDOFF_TIMEOUT_SECONDS says otherwise', () => {
  assert.match(fs.readFileSync(SCRIPT, 'utf8'), /^TIMEOUT_SECONDS = Float\(ENV\.fetch\('HANDOFF_TIMEOUT_SECONDS', '1800'\)\)$/m);
});

// Landing S1-06g (S1-06f-verify, bad news 1): a child that dies (the OOM killer's SIGKILL) or ends in error before it
// wrote its own .fail would leave no .fail, no line and no alarm; the parent writes the .fail then.
for (const [name, env, reason] of [
  ['killed by a signal (OOM)', { STUB_KILL: '1' }, 'hand-off ended by signal KILL'],
  ['ended with exit 3', { STUB_EXIT: '3' }, 'hand-off ended by exit 3'],
] as [string, Record<string, string>, string][]) {
  test(`a hand-off child ${name} without a .fail of its own: the parent writes it, exit 1 (landing S1-06g)`, () => {
    archived();
    const run = handoff(['-m', ID], env);
    assert.equal(run.status, 1, run.stderr);
    assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ ${reason}\\n$`));
    assert.equal(run.lines.at(-1), `recording-handoff: ${ID}: ${reason}; run rap-enqueue.rb sanity ${ID} to try again`);
    assert.equal(fs.existsSync(path.join(target, 'ready', ID)), false);
    const [line] = norecord(1, { HANDOFF_STAGE: 'example' }).lines.map((l) => JSON.parse(l));
    assert.deepEqual([line.recordingHandoff, line.id], ['failed', ID]);
    assert.match(line.reason, new RegExp(`Z ${reason}$`));
  });
}

test('a .fail of an earlier run is written anew when the child dies, so the watcher reports it again (landing S1-06g)', () => {
  archived();
  fs.mkdirSync(status, { recursive: true });
  const fail = path.join(status, `${ID}.fail`);
  fs.writeFileSync(fail, '2026-11-24T10:00:00Z 3 attempts, last: Errno::EIO: Input/output error\n');
  fs.utimesSync(fail, new Date('2026-11-24T10:00:00Z'), new Date('2026-11-24T10:00:00Z'));
  assert.equal(handoff(['-m', ID], { STUB_KILL: '1' }).status, 1);
  assert.match(fs.readFileSync(fail, 'utf8'), /Z hand-off ended by signal KILL\n$/);
  assert.ok(fs.statSync(fail).mtimeMs > Date.parse('2026-11-24T10:00:00Z'));
});

// Landing S1-06h (S1-06g-verify, bad news 4): File.write followed a link in place of <id>.fail, in the parent and in
// the child. Now a new file is renamed over it: the link goes, its target stays, and the watcher reports the .fail.
for (const [name, env, reason] of [
  ['the parent (child ended with exit 3)', { STUB_EXIT: '3' }, 'hand-off ended by exit 3'],
  ['the child (3 failed attempts)', { STUB_FAIL_ATTEMPTS: '1,2,3' }, '3 attempts, last: Errno::EIO: '],
] as [string, Record<string, string>, string][]) {
  for (const dangling of [false, true]) {
    test(`a ${dangling ? 'dangling ' : ''}link in place of <id>.fail is replaced, not written through, by ${name} (landing S1-06h)`, () => {
      archived();
      fs.mkdirSync(status, { recursive: true });
      const outside = path.join(dir, 'outside');
      if (!dangling) fs.writeFileSync(outside, 'untouched');
      fs.symlinkSync(outside, path.join(status, `${ID}.fail`));
      assert.equal(handoff(['-m', ID], env).status, 1);
      if (dangling) assert.equal(fs.existsSync(outside), false, 'no file created at the link\'s target');
      else assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
      const fail = path.join(status, `${ID}.fail`);
      assert.ok(fs.lstatSync(fail).isFile());
      assert.ok(fs.readFileSync(fail, 'utf8').includes(`Z ${reason}`));
      assert.deepEqual(fs.readdirSync(status), [`${ID}.fail`], 'no temporary file left');
      const [line] = norecord(1, { HANDOFF_STAGE: 'example' }).lines.map((l) => JSON.parse(l));
      assert.equal(line.id, ID);
    });
  }
}

// Landing S1-06i (S1-06h-verify, bad news 3 and 4): a link at the temporary name <id>.fail.<pid>. O_NOFOLLOW kept a
// symlink there from being followed, but a hard link was written through (File.write opens with O_TRUNC).
for (const [name, env, reason] of [
  ['the parent (child ended with exit 3)', { STUB_EXIT: '3' }, 'hand-off ended by exit 3'],
  ['the child (3 failed attempts)', { STUB_FAIL_ATTEMPTS: '1,2,3' }, '3 attempts, last: Errno::EIO: '],
] as [string, Record<string, string>, string][]) {
  for (const kind of ['symlink', 'hardlink']) {
    test(`a ${kind} already at <id>.fail.<pid> is removed first: ${name} writes the .fail, the link's target keeps its content (landing S1-06i)`, () => {
      archived();
      const outside = path.join(dir, 'outside');
      fs.writeFileSync(outside, 'untouched');
      assert.equal(handoff(['-m', ID], { ...env, STUB_TMP_LINK: kind, STUB_TMP_AT: 'mkdir', STUB_TMP_TARGET: outside, STUB_TMP_ID: ID }).status, 1);
      assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
      const fail = path.join(status, `${ID}.fail`);
      assert.ok(fs.lstatSync(fail).isFile());
      assert.ok(fs.readFileSync(fail, 'utf8').includes(`Z ${reason}`));
      assert.deepEqual(fs.readdirSync(status), [`${ID}.fail`], 'no temporary file left');
    });

    test(`a ${kind} put at <id>.fail.<pid> after the removal is refused (O_EXCL) by ${name}: its target keeps its content (landing S1-06i)`, () => {
      archived();
      const outside = path.join(dir, 'outside');
      fs.writeFileSync(outside, 'untouched');
      const run = handoff(['-m', ID], { ...env, STUB_TMP_LINK: kind, STUB_TMP_AT: 'write', STUB_TMP_TARGET: outside, STUB_TMP_ID: ID });
      assert.equal(run.status, 1);
      assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
      assert.ok(run.lines.some((l) => l.startsWith(`recording-handoff: ${ID}: cannot write ${path.join(status, `${ID}.fail`)}: Errno::EEXIST`)), run.lines.join('\n'));
      assert.equal(fs.existsSync(path.join(status, `${ID}.fail`)), false);
    });
  }
}

// O_EXCL alone refuses a link at the name (EEXIST, open(2)), so no run tells O_NOFOLLOW's absence apart; the flag
// stays as a second guard, and this pins it (mutant S2 of S1-06h-verify).
test('the temporary .fail is opened with O_NOFOLLOW and O_EXCL after its name is removed (landing S1-06i)', () => {
  assert.match(fs.readFileSync(SCRIPT, 'utf8'), /^ {2}FileUtils\.rm_f\(tmp\)\n {2}File\.write\(tmp, .*, flags: File::NOFOLLOW \| File::EXCL\)$/m);
});

for (const link of ['tmp', 'ready']) {
  test(`a link in place of ${link}/ on the access point is not followed: .fail, nothing copied (landing S1-06f)`, () => {
    archived();
    fs.mkdirSync(path.join(dir, 'elsewhere'));
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(target, link));
    const run = handoff(['-m', ID], { HANDOFF_ATTEMPTS: '1' });
    assert.equal(run.status, 1);
    assert.match(run.lines[0], new RegExp(`RuntimeError: ${path.join(target, link)} is not a directory`));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'elsewhere')), []);
    assert.ok(fs.existsSync(path.join(status, `${ID}.fail`)));
  });
}

test('HANDOFF_ATTEMPTS sets the attempts; a missing raw/<id> fails each of them', () => {
  const run = handoff(['-m', ID], { HANDOFF_ATTEMPTS: '2' });
  assert.equal(run.status, 1);
  assert.deepEqual(run.lines.slice(0, 2), [1, 2].map((n) => `recording-handoff: ${ID}: attempt ${n} of 2 failed: RuntimeError: ${path.join(raw, ID)} is not a directory`));
  assert.match(fs.readFileSync(path.join(status, `${ID}.fail`), 'utf8'), / 2 attempts, last: RuntimeError: /);
});

test('another run that renamed its copy first: the recording is there, exit 0, no .fail', () => {
  archived();
  const run = handoff(['-m', ID], { STUB_FAIL_ATTEMPTS: '1', STUB_RACE: '1' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.lines, [`recording-handoff: ${ID} handed off to ${path.join(target, 'ready', ID)}`]);
  assert.equal(fs.existsSync(path.join(status, `${ID}.fail`)), false);
  assert.deepEqual(fs.readdirSync(path.join(target, 'tmp')), []);
});

test('raw/<id> that is a symbolic link is not followed', () => {
  fs.mkdirSync(path.join(dir, 'elsewhere'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'elsewhere', 'secret'), 'x');
  fs.mkdirSync(raw, { recursive: true });
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(raw, ID));
  const run = handoff(['-m', ID], { HANDOFF_ATTEMPTS: '1' });
  assert.equal(run.status, 1);
  assert.equal(fs.existsSync(path.join(target, 'ready', ID)), false);
});

for (const [name, args] of [
  ['no -m', []],
  ['-m without a value', ['-m']],
  ['a path', ['-m', '../../etc']],
  ['an id with a path after it', ['-m', `${ID}/../../etc`]],
  ['a path before an id', ['-m', `../../${ID}`]],
  ['an id with a new line', ['-m', `${ID}\n`]],
  ['upper-case hex', ['-m', ID.toUpperCase()]],
  ['a short timestamp', ['-m', ID.slice(0, -1)]],
  ['only the meeting part', ['-m', ID.slice(0, 40)]],
] as [string, string[]][]) {
  test(`a record id that is not <40 hex>-<13 digits> is refused before any file is touched: ${name}`, () => {
    archived();
    const run = handoff(args);
    assert.equal(run.status, 2);
    assert.deepEqual(run.lines, ['recording-handoff: refused: -m needs a record id of 40 hex digits, a hyphen and 13 digits']);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(status), false);
  });
}

test('the log names ids, paths and errors, never what a recording holds', () => {
  archived();
  const runs = [handoff(['-m', ID], { STUB_FAIL_ATTEMPTS: '1' }), handoff(['-m', ID])];
  for (const run of runs) {
    for (const line of run.lines) assert.match(line, /^recording-handoff: /);
    assert.doesNotMatch(run.lines.join('\n'), /secret-marker/);
  }
});

// --norecord (landing S1-06e): the program recording_norecord of the recordings container's supervisord.
function norecord(rounds = 1, env: Record<string, string> = {}) {
  return handoff(['--norecord'], { HANDOFF_ARCHIVED_DIR: path.join(dir, 'archived'), HANDOFF_NORECORD_ROUNDS: String(rounds), HANDOFF_NORECORD_SECONDS: '0', ...env });
}
const archivedStatus = (name: string) => {
  fs.mkdirSync(path.join(dir, 'archived'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'archived', name), 'Archived (no recording marks');
};

test('--norecord: a meeting archived without recording marks gets an empty marker norecord/<id>, once; a recorded one, a segment or another name none', () => {
  const recorded = `${'f'.repeat(40)}-1764000000001`;
  archivedStatus(`${ID}.norecord`);
  archivedStatus(`${recorded}.done`);
  archivedStatus(`${recorded}-1764000000999.norecord`);
  archivedStatus(`${ID}.fail`);
  archivedStatus('x.norecord');
  // A name without the suffix, even a record id, is no norecord status.
  archivedStatus(`${'e'.repeat(40)}-1764000000002`);
  const run = norecord(2);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readdirSync(path.join(target, 'norecord')), [ID]);
  assert.equal(fs.readFileSync(path.join(target, 'norecord', ID), 'utf8'), '');
  assert.deepEqual(run.lines, [`recording-handoff: ${ID}: archived without recording marks, ${path.join(target, 'norecord', ID)} written`], 'two rounds, one marker');
  // A marker that is there already (another process wrote it) is no error and no second line.
  const again = norecord(1);
  assert.equal(again.status, 0);
  assert.deepEqual(again.lines, []);
  // Upstream's status files stay as they are.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'archived')).sort(), [`${ID}.fail`, `${ID}.norecord`, `${recorded}-1764000000999.norecord`, `${recorded}.done`, 'x.norecord', `${'e'.repeat(40)}-1764000000002`].sort());
});

test('--norecord reports each status/handoff/<id>.fail once as a JSON line with the stage, from the host\'s disk only (landing S1-06f)', () => {
  const other = `${'f'.repeat(40)}-1764000000001`;
  fs.mkdirSync(status, { recursive: true });
  fs.writeFileSync(path.join(status, `${ID}.fail`), '2026-11-25T10:00:00Z 3 attempts, last: Errno::EIO: Input/output error\n');
  fs.writeFileSync(path.join(status, 'x.fail'), 'not a record id\n');
  fs.writeFileSync(path.join(dir, 'elsewhere.txt'), 'secret-marker\n');
  fs.symlinkSync(path.join(dir, 'elsewhere.txt'), path.join(status, `${other}.fail`));
  fs.mkdirSync(path.join(status, `${'e'.repeat(40)}-1764000000002.fail`));
  // The access point does not exist: reading the failures needs only the host's disk.
  const run = norecord(3, { HANDOFF_STAGE: 'example', HANDOFF_DIR: path.join(dir, 'no-such-mount') });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.lines.map((l) => JSON.parse(l)), [{ recordingHandoff: 'failed', stage: 'example', id: ID, reason: '2026-11-25T10:00:00Z 3 attempts, last: Errno::EIO: Input/output error' }]);
  assert.doesNotMatch(run.lines.join('\n'), /secret-marker/);
  assert.equal(fs.existsSync(path.join(dir, 'no-such-mount')), false);
});

test('--norecord reads at most 512 bytes of a .fail for its reason (mutant X12 of S1-06f-verify, landing S1-06g)', () => {
  fs.mkdirSync(status, { recursive: true });
  const text = `2026-11-25T10:00:00Z ${'x'.repeat(2000)}`;
  fs.writeFileSync(path.join(status, `${ID}.fail`), `${text}\n`);
  const [line] = norecord(1, { HANDOFF_STAGE: 'example' }).lines.map((l) => JSON.parse(l));
  assert.equal(line.reason, text.slice(0, 512));
});

// Landing S1-06h (S1-06g-verify, bad news 4): byte 512 inside a character, or bytes that are no UTF-8 at all, made
// JSON.generate throw; the line was lost, and never written later, as the .fail counted as reported.
for (const [name, body, reason] of [
  ['byte 512 inside a two-byte character', `Tx ${'ä'.repeat(600)}`, `Tx ${'ä'.repeat(254)}\uFFFD`],
  ['byte 512 after the first of three bytes', `T ${'x'.repeat(509)}€`, `T ${'x'.repeat(509)}\uFFFD`],
  ['byte 512 after the second of three bytes', `T ${'x'.repeat(508)}€`, `T ${'x'.repeat(508)}\uFFFD`],
] as [string, string, string][]) {
  test(`--norecord reports a .fail whose ${name} as valid UTF-8 (landing S1-06h)`, () => {
    fs.mkdirSync(status, { recursive: true });
    fs.writeFileSync(path.join(status, `${ID}.fail`), `${body}\n`);
    const run = norecord(1, { HANDOFF_STAGE: 'example' });
    assert.equal(run.lines.length, 1, run.lines.join('\n'));
    assert.equal(JSON.parse(run.lines[0]).reason, reason);
  });
}

test('--norecord reports a .fail with bytes that are no UTF-8 (Latin-1) as valid UTF-8, and the next .fail too (landing S1-06h)', () => {
  const other = `${'f'.repeat(40)}-1764000000001`;
  fs.mkdirSync(status, { recursive: true });
  fs.writeFileSync(path.join(status, `${ID}.fail`), Buffer.from('T Gr\xfc\xdfe\n', 'latin1'));
  fs.writeFileSync(path.join(status, `${other}.fail`), 'T next\n');
  const run = norecord(1, { HANDOFF_STAGE: 'example' });
  assert.deepEqual(run.lines.map((l) => JSON.parse(l)).map((l) => [l.id, l.reason]), [[ID, 'T Gr\uFFFD\uFFFDe'], [other, 'T next']]);
});

test('a norecord marker that hangs on EFS does not hold back the failure line (its own thread)', () => {
  fs.mkdirSync(status, { recursive: true });
  fs.writeFileSync(path.join(status, `${ID}.fail`), '2026-11-25T10:00:00Z no hand-off within 1800 s, stopped\n');
  archivedStatus(`${'f'.repeat(40)}-1764000000001.norecord`);
  const run = spawnSync('ruby', ['-r', path.join(dir, 'stub.rb'), SCRIPT, '--norecord'], {
    encoding: 'utf8', timeout: 4000,
    env: { PATH: process.env.PATH, HANDOFF_STATUS_DIR: status, HANDOFF_DIR: target, HANDOFF_ARCHIVED_DIR: path.join(dir, 'archived'), HANDOFF_NORECORD_ROUNDS: '1', HANDOFF_NORECORD_SECONDS: '0', HANDOFF_STAGE: 'example', STUB_HANG_MKDIR: '1' },
  });
  assert.equal(run.signal, 'SIGTERM', 'still hanging in the marker write when stopped');
  const lines = run.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.recordingHandoff, l.id]), [['failed', ID]]);
});

test('the hand-off\'s own .fail line is what the watcher reports: a failed hand-off, then one JSON line', () => {
  archived();
  assert.equal(handoff(['-m', ID], { STUB_FAIL_ATTEMPTS: '1,2,3' }).status, 1);
  const run = norecord(1, { HANDOFF_STAGE: 'example' });
  const [line] = run.lines.map((l) => JSON.parse(l));
  assert.deepEqual([line.recordingHandoff, line.stage, line.id], ['failed', 'example', ID]);
  assert.match(line.reason, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 3 attempts, last: Errno::EIO: /);
});

test('--norecord: without status/archived/ yet nothing happens; a link in the marker\'s place is not followed', () => {
  assert.equal(norecord(1).status, 0);
  assert.equal(fs.existsSync(path.join(target, 'norecord')), false);
  archivedStatus(`${ID}.norecord`);
  fs.mkdirSync(path.join(target, 'norecord'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'outside'), 'untouched');
  fs.symlinkSync(path.join(dir, 'outside'), path.join(target, 'norecord', ID));
  const run = norecord(1);
  assert.equal(run.status, 0);
  assert.deepEqual(run.lines, [], 'the link counts as a marker that is there');
  assert.equal(fs.readFileSync(path.join(dir, 'outside'), 'utf8'), 'untouched');
});

test('--norecord: a round that fails (the mount refuses the marker) is logged, and the next round writes it', () => {
  archivedStatus(`${ID}.norecord`);
  fs.mkdirSync(target, { recursive: true });
  // A file where the directory norecord/ belongs: mkdir_p fails in every round.
  fs.writeFileSync(path.join(target, 'norecord'), '');
  const run = norecord(2);
  assert.equal(run.status, 0);
  assert.equal(run.lines.filter((l) => /^recording-handoff: norecord: Errno::EEXIST: /.test(l)).length, 2, run.lines.join('\n'));
  fs.rmSync(path.join(target, 'norecord'));
  assert.equal(norecord(1).status, 0);
  assert.ok(fs.statSync(path.join(target, 'norecord', ID)).isFile());
});
