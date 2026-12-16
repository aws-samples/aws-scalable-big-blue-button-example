import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { GetSecretValueCommand, PutSecretValueCommand, ResourceNotFoundException } from '@aws-sdk/client-secrets-manager';
import { DEFAULT_PRESENTATION, defaultPresentationHelper, SECRET_LIMIT } from '../src/default-presentation.ts';
import type { DefaultPresentationDeps } from '../src/default-presentation.ts';
import type { Request } from '../src/lifecycle.ts';

// owner-order: 2026-11-18 (no run-time dependency on GitHub for default.pdf); regression: D9 (default.pdf 404 on test1)

/** A stand-in for the file: the helper checks only size and hash, so the test pins its own. */
const FILE = Buffer.from('%PDF-1.4 stand-in for default.pdf\n'.repeat(40));
const SHA = createHash('sha256').update(FILE).digest('hex');
const SECRET = 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:bbb-example-default-presentation-AbCdEf';
const properties = { SecretId: SECRET, Url: 'https://raw.githubusercontent.com/o/r/0123456789abcdef0123456789abcdef01234567/default.pdf', Sha256: SHA, Bytes: String(FILE.length) };
const request = (action: Request['action'], p: Record<string, unknown> = properties, physicalId?: string): Request => ({ action, properties: p, physicalId, deadline: Date.now() + 60_000 });

const iamDenied = (action: string) => Object.assign(new Error(`User: arn:aws:sts::123456789012:assumed-role/r/bbb-example-default-presentation is not authorized to perform: ${action} because no identity-based policy allows the ${action} action`), { name: 'AccessDeniedException' });

/**
 * Fake Secrets Manager holding `stored`, and a fetch that answers `answer` (or throws it); IAM refuses GetSecretValue
 * and PutSecretValue `refuse.get` and `refuse.put` times before they answer. A fake clock.
 */
function fake(stored: string | undefined | Error, answer: { status: number; body?: Buffer } | Error = { status: 200, body: FILE }, refuse = { get: 0, put: 0 }) {
  const state = { stored, fetched: [] as string[], put: [] as string[], chunks: 0, now: 0, slept: [] as number[], lines: [] as string[] };
  const deps: DefaultPresentationDeps = {
    secrets: {
      send: (async (command: unknown) => {
        if (command instanceof GetSecretValueCommand && refuse.get-- > 0) throw iamDenied('secretsmanager:GetSecretValue');
        if (command instanceof PutSecretValueCommand && refuse.put-- > 0) throw iamDenied('secretsmanager:PutSecretValue');
        if (command instanceof GetSecretValueCommand) {
          if (state.stored instanceof Error) throw state.stored;
          return { SecretString: state.stored };
        }
        if (command instanceof PutSecretValueCommand) {
          state.put.push(command.input.SecretString!);
          state.stored = command.input.SecretString;
          return {};
        }
        throw new Error('unexpected command');
      }) as DefaultPresentationDeps['secrets']['send'],
    },
    fetch: async (url, init) => {
      state.fetched.push(`${url} ${init.redirect}`);
      if (answer instanceof Error) throw answer;
      const body = answer.body ?? Buffer.alloc(0);
      // In chunks of 1000 bytes, as a stream delivers them; state.chunks counts what was read.
      return { status: answer.status, body: (async function* () { for (let i = 0; i < body.length; i += 1000) { state.chunks += 1; yield Uint8Array.from(body.subarray(i, i + 1000)); } })() };
    },
    log: (line) => state.lines.push(line),
    sleep: async (ms) => { state.slept.push(ms); state.now += ms; },
    now: () => state.now,
  };
  return { deps, state };
}

test('the pin: the commit of tag v4.0.2, the documented size and SHA-256, and it fits a secret as base64', () => {
  assert.match(DEFAULT_PRESENTATION.url, /^https:\/\/raw\.githubusercontent\.com\/bigbluebutton\/bigbluebutton\/f31e684f6eb30722acd09fe457fa34d8ee4d7796\/bigbluebutton-config\/assets\/default\.pdf$/);
  assert.equal(DEFAULT_PRESENTATION.sha256, 'c533f88668ba79bafc665a485abf9b6392ed4faf31c65c895b5d15d3b39a7b06');
  assert.equal(DEFAULT_PRESENTATION.bytes, 42107);
  assert.ok(Math.ceil(DEFAULT_PRESENTATION.bytes / 3) * 4 <= SECRET_LIMIT);
});

test('create: fetches without redirects, checks size and hash, stores the file as base64, answers its hash', async () => {
  const { deps, state } = fake(undefined, { status: 200, body: FILE });
  assert.deepEqual(await defaultPresentationHelper(request('create'), deps), { physicalId: SHA, data: { Sha256: SHA } });
  assert.deepEqual(state.fetched, [`${properties.Url} error`]);
  assert.deepEqual(state.put, [FILE.toString('base64')]);
});

test('a secret with the deploy\'s placeholder, or without a value yet, is no stored file: the file is fetched', async () => {
  for (const stored of ['{"placeholder":"abc"}', new ResourceNotFoundException({ message: 'no value', $metadata: {} })]) {
    const { deps, state } = fake(stored);
    await defaultPresentationHelper(request('create'), deps);
    assert.deepEqual(state.put, [FILE.toString('base64')]);
  }
});

test('update with the file stored already: no fetch at all, so GitHub is not needed', async () => {
  const { deps, state } = fake(FILE.toString('base64'), new Error('GitHub down'));
  assert.deepEqual(await defaultPresentationHelper(request('update'), deps), { physicalId: SHA, data: { Sha256: SHA } });
  assert.deepEqual([state.fetched, state.put], [[], []]);
});

test('GitHub down, an error status, another size or another hash: the deploy fails with the reason, the stored copy stays', async () => {
  const old = Buffer.from('the copy of an earlier deploy').toString('base64');
  const cases: Array<[string, { status: number; body?: Buffer } | Error, RegExp]> = [
    ['unreachable', new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com'), /the download failed: getaddrinfo ENOTFOUND/],
    ['503', { status: 503 }, /the server answered 503/],
    ['a redirect target', { status: 302 }, /the server answered 302/],
    ['short', { status: 200, body: FILE.subarray(1) }, new RegExp(`${FILE.length - 1} bytes instead of ${FILE.length}`)],
    ['long', { status: 200, body: Buffer.concat([FILE, Buffer.alloc(10_000)]) }, new RegExp(`more than ${FILE.length} bytes`)],
    ['changed', { status: 200, body: Buffer.concat([FILE.subarray(1), Buffer.from('x')]) }, /SHA-256 [0-9a-f]{64} instead of/],
  ];
  for (const [name, answer, reason] of cases) {
    const { deps, state } = fake(old, answer);
    await assert.rejects(defaultPresentationHelper(request('update'), deps), (e: Error) => reason.test(e.message) && /The deploy stops; a stage that has the file keeps its stored copy\./.test(e.message), name);
    assert.deepEqual([state.put, state.stored], [[], old], name);
  }
});

test('refused before any call: no https URL, no SHA-256, a size that does not fit a secret', async () => {
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...properties, Url: 'http://example.org/default.pdf' }, /no https:\/\/ URL/],
    [{ ...properties, Url: 'https://example.org/default.pdf' }, /is not on raw\.githubusercontent\.com/],
    [{ ...properties, Url: 'https://raw.githubusercontent.com.example.org/default.pdf' }, /is not on raw\.githubusercontent\.com/],
    [{ ...properties, Sha256: 'abc' }, /no SHA-256/],
    [{ ...properties, Bytes: String(49153) }, /do not fit a secret/],
    [{ ...properties, Bytes: '0' }, /do not fit a secret/],
  ];
  for (const [p, reason] of bad) {
    const { deps, state } = fake(undefined);
    await assert.rejects(defaultPresentationHelper(request('create', p), deps), reason);
    assert.deepEqual([state.fetched, state.put], [[], []]);
  }
});

test('a Secrets Manager error other than "no value" fails the deploy before any fetch', async () => {
  const { deps, state } = fake(new Error('AccessDeniedException'));
  await assert.rejects(defaultPresentationHelper(request('create'), deps), /AccessDeniedException/);
  assert.deepEqual([state.fetched, state.put], [[], []]);
});

test('a larger answer is read no further than the pinned size plus one chunk', async () => {
  const { deps, state } = fake(undefined, { status: 200, body: Buffer.alloc(FILE.length * 100) });
  await assert.rejects(defaultPresentationHelper(request('create'), deps), /more than/);
  assert.ok(state.chunks <= Math.ceil(FILE.length / 1000) + 1, `${state.chunks} chunks read`);
});

test('an answer without a body is 0 bytes: refused', async () => {
  const { deps } = fake(undefined);
  await assert.rejects(defaultPresentationHelper(request('create'), { ...deps, fetch: async () => ({ status: 200, body: null }) }), new RegExp(`0 bytes instead of ${FILE.length}`));
});

test('delete does nothing: the secret goes with the stage', async () => {
  const { deps, state } = fake(new Error('must not be read'), new Error('must not be fetched'));
  assert.deepEqual(await defaultPresentationHelper(request('delete', properties, SHA), deps), { physicalId: SHA });
  assert.deepEqual(await defaultPresentationHelper(request('delete', properties), deps), { physicalId: 'not-created' });
  assert.deepEqual([state.fetched, state.put], [[], []]);
});

test('IAM refuses GetSecretValue and PutSecretValue until it has applied the role\'s policy: the helper waits and stores the file', async () => {
  const f = fake(undefined, undefined, { get: 2, put: 1 });
  assert.deepEqual(await defaultPresentationHelper(request('create'), f.deps), { physicalId: SHA, data: { Sha256: SHA } });
  assert.deepEqual(f.state.put, [FILE.toString('base64')]);
  assert.deepEqual(f.state.slept, [1000, 2000, 1000]);
  assert.deepEqual(f.state.lines.filter((l) => l.includes(' refused (attempt ')).map((l) => l.split(' ')[0]), ['GetSecretValue', 'GetSecretValue', 'PutSecretValue']);
});

test('GetSecretValue refused for good: it fails after UNTIL_DEADLINE_MS less the fetch timeout (810 s), nothing fetched or written', async () => {
  const f = fake(undefined, undefined, { get: Infinity, put: 0 });
  await assert.rejects(defaultPresentationHelper({ ...request('create'), deadline: Number.MAX_SAFE_INTEGER }, f.deps),
    /^Error: GetSecretValue still refused after 31 attempt\(s\) over 781 s .*secretsmanager:GetSecretValue/);
  assert.deepEqual([f.state.fetched, f.state.put], [[], []]);
});
