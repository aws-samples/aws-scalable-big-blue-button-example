// The probe (src/probe.ts, src/handlers/probe.ts): its allowlist, and its limits on a real HTTP exchange with a local
// server (127.0.0.1 only, node:http as the transport in place of node:https).
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { probeConfig, probeHandler } from '../../src/handlers/probe.ts';
import { allow, fetchTarget, HOST_TIMEOUT_MS, inCidr, MAX_BYTES, Refused, TIMEOUT_MS, tooLargeOrSlow, WITHHELD } from '../../src/probe.ts';
import type { Transport } from '../../src/probe.ts';
import { apiChecksum, chatCall, parseChatSent } from '../../src/bbb.ts';
import { parseServers } from '../../src/scalelite.ts';

const config = { domain: 'conference.example.com', vpcCidr: '10.20.0.0/16', calls: 'scaler' } as const;
const ok = (url: string, method: 'GET' | 'POST' = 'GET', body?: string) => allow({ url, method, ...(body === undefined ? {} : { body }) }, config);
const refused = (input: unknown, why: RegExp) => assert.throws(() => allow(input, config), (e: Error) => e instanceof Refused && why.test(e.message));
const S = 'https://scalelite.conference.example.com/scalelite/api';
const H = 'https://g1-2.bbb.conference.example.com/bigbluebutton/api';

test('allowed: the four Scalelite calls, the two host calls by name, and the two by private address on 8443', () => {
  for (const c of ['getServers', 'getServerInfo']) assert.equal(ok(`${S}/${c}?checksum=a`).insecure, false);
  for (const c of ['addServer', 'updateServer']) assert.equal(ok(`${S}/${c}?checksum=a`, 'POST', '{}').insecure, false);
  for (const c of ['getMeetings', 'getRecordings']) {
    assert.equal(ok(`${H}/${c}?checksum=a`).insecure, false);
    assert.equal(ok(`https://10.20.3.25:8443/bigbluebutton/api/${c}?state=processing&checksum=a`).insecure, true);
  }
  assert.equal(ok('https://G45-12.BBB.Conference.Example.com/bigbluebutton/api/getMeetings?checksum=a').url.hostname, 'g45-12.bbb.conference.example.com');
});

test('refused: every other URL, method, port, path or body', () => {
  refused(null, /no url/);
  refused({ method: 'GET' }, /no url/);
  refused({ url: `${H}/getMeetings?checksum=a`, method: 'DELETE' }, /GET or POST/);
  refused({ url: 'not a url', method: 'GET' }, /not a URL/);
  refused({ url: `http://g1-2.bbb.conference.example.com/bigbluebutton/api/getMeetings?checksum=a`, method: 'GET' }, /https only/);
  refused({ url: `https://user:pw@g1-2.bbb.conference.example.com/bigbluebutton/api/getMeetings?checksum=a`, method: 'GET' }, /user info/);
  refused({ url: `${H}/getMeetings?checksum=a#x`, method: 'GET' }, /fragment/);
  refused({ url: `${H}/getMeetings`, method: 'GET' }, /unsigned/);
  // Names
  for (const host of ['conference.example.com', 'scalelite.example.com', 'evil.com', 'g1-2.bbb.conference.example.com.evil.com', 'bbb.conference.example.com',
    'x.bbb.conference.example.com', 'g0-1.bbb.conference.example.com', 'g1-2.g1-2.bbb.conference.example.com', 'scalelite.conference.example.com.evil.com',
    'metadata.google.internal', 'localhost', '[::1]']) {
    refused({ url: `https://${host}/bigbluebutton/api/getMeetings?checksum=a`, method: 'GET' }, /not allowed|outside|not getMeetings|port/);
  }
  // Paths and methods
  refused({ url: `${H}/create?checksum=a`, method: 'GET' }, /not getMeetings or getRecordings/);
  refused({ url: `${H}/end?checksum=a`, method: 'GET' }, /not getMeetings or getRecordings/);
  refused({ url: 'https://g1-2.bbb.conference.example.com/bigbluebutton/api/getMeetings/../end?checksum=a', method: 'GET' }, /not getMeetings/);
  refused({ url: `${H}/getMeetings?checksum=a`, method: 'POST', body: '{}' }, /GET without a body/);
  refused({ url: `${S}/deleteServer?checksum=a`, method: 'POST', body: '{}' }, /not an allowed Scalelite call/);
  refused({ url: `${S}/panicServer?checksum=a`, method: 'POST', body: '{}' }, /not an allowed Scalelite call/);
  refused({ url: `${S}/addTenant?checksum=a`, method: 'POST', body: '{}' }, /not an allowed Scalelite call/);
  refused({ url: `${S}/getServers?checksum=a`, method: 'POST' }, /takes GET/);
  refused({ url: `${S}/updateServer?checksum=a`, method: 'GET' }, /takes POST/);
  refused({ url: 'https://scalelite.conference.example.com/bigbluebutton/api/create?checksum=a', method: 'GET' }, /not an allowed Scalelite call/);
  refused({ url: `${S}/getServers?checksum=a`, method: 'GET', body: '' }, /body only with POST/);
  refused({ url: `${S}/addServer?checksum=a`, method: 'POST', body: 'x'.repeat(17 * 1024) }, /body too large/);
  // Ports
  refused({ url: 'https://scalelite.conference.example.com:8443/scalelite/api/getServers?checksum=a', method: 'GET' }, /port 443 only/);
  refused({ url: 'https://g1-2.bbb.conference.example.com:8443/bigbluebutton/api/getMeetings?checksum=a', method: 'GET' }, /port 443 only/);
  // The private-address exception: only inside the VPC, only 8443, only the two read calls.
  refused({ url: 'https://10.20.3.25/bigbluebutton/api/getMeetings?checksum=a', method: 'GET' }, /only on port 8443/);
  refused({ url: 'https://10.20.3.25:443/bigbluebutton/api/getMeetings?checksum=a', method: 'GET' }, /only on port 8443/);
  refused({ url: 'https://10.20.3.25:8080/bigbluebutton/api/getMeetings?checksum=a', method: 'GET' }, /only on port 8443/);
  refused({ url: 'https://10.20.3.25:8443/bigbluebutton/api/end?checksum=a', method: 'GET' }, /not getMeetings/);
  refused({ url: 'https://10.20.3.25:8443/scalelite/api/getServers?checksum=a', method: 'GET' }, /not getMeetings/);
  for (const ip of ['10.21.0.1', '169.254.169.254', '127.0.0.1', '192.168.1.1', '172.16.0.1', '8.8.8.8', '0.0.0.0']) {
    refused({ url: `https://${ip}:8443/bigbluebutton/api/getMeetings?checksum=a`, method: 'GET' }, /outside the VPC/);
  }
  refused({ url: 'https://[fd00::1]:8443/bigbluebutton/api/getMeetings?checksum=a', method: 'GET' }, /not allowed/);
  // Other spellings of an address are normalized by the URL parser first and then judged like the dotted form.
  assert.equal(ok('https://0x0a140319:8443/bigbluebutton/api/getMeetings?checksum=a').url.hostname, '10.20.3.25');
  refused({ url: 'https://0x7f000001:8443/bigbluebutton/api/getMeetings?checksum=a', method: 'GET' }, /outside the VPC/);
});

test('VPC range check', () => {
  assert.ok(inCidr('10.20.0.0', '10.20.0.0/16'));
  assert.ok(inCidr('10.20.255.255', '10.20.0.0/16'));
  assert.ok(!inCidr('10.21.0.0', '10.20.0.0/16'));
  assert.ok(!inCidr('10.20.0.1', 'nonsense'));
  assert.ok(!inCidr('10.20.0.256', '10.20.0.0/16'));
});

// A local server that answers by path; it listens on 127.0.0.1 only and ends with the tests.
let server: http.Server;
let port = 0;
/**
 * BigBlueButton's own check: the checksum over call name + the query string as it arrived, without `&checksum=…`, +
 * the shared secret (API Security Model). The answer of a host that has the secret BBB_SECRET.
 */
const BBB_SECRET = 's'.repeat(40);
function bbbChecks(call: string, path: string): string {
  const query = path.slice(path.indexOf('?') + 1);
  const m = /^(.*?)&?checksum=([0-9a-f]+)$/.exec(query);
  return m !== null && m[2] === apiChecksum(call, m[1], BBB_SECRET)
    ? '<response><returncode>SUCCESS</returncode><messageKey></messageKey><message></message></response>'
    : '<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey><message>Checksums do not match</message></response>';
}

/** Set: the local server answers every other path with exactly this. */
let canned: { status: number; body: string } | undefined;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url!.startsWith('/redirect')) { res.writeHead(302, { location: 'https://evil.example/' }); res.end(); return; }
    if (req.url!.startsWith('/big-declared')) { res.writeHead(200, { 'content-length': String(MAX_BYTES + 1) }); res.end(); return; }
    if (req.url!.startsWith('/big-streamed')) { res.writeHead(200); for (let i = 0; i < 20; i++) res.write(Buffer.alloc(64 * 1024, 120)); res.end(); return; }
    if (req.url!.startsWith('/slow')) { setTimeout(() => { res.writeHead(200); res.end('late'); }, 500); return; }
    if (req.url!.startsWith('/bigbluebutton/api/sendChatMessage?')) { res.writeHead(200); res.end(bbbChecks('sendChatMessage', req.url!)); return; }
    if (canned) { res.writeHead(canned.status); res.end(canned.body); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ method: req.method, type: req.headers['content-type'] ?? null, body })); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

/** node:http to the local server in place of node:https to the target; records the TLS choice. */
const seen: boolean[] = [];
const local: Transport = (url, options, done) => {
  seen.push(options.rejectUnauthorized);
  return http.request({ host: '127.0.0.1', port, path: url.pathname + url.search, method: options.method, headers: options.headers, timeout: options.timeout }, done);
};
const target = (path: string, method: 'GET' | 'POST' = 'GET', body?: string) => ({ url: new URL(`https://scalelite.conference.example.com${path}`), method, body, insecure: false });

test('fetch: returns status and body; a POST carries JSON with its length', async () => {
  const r = await fetchTarget(target('/scalelite/api/addServer?checksum=a', 'POST', '{"a":1}'), local);
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { method: 'POST', type: 'application/json', body: '{"a":1}' });
});

test('fetch: no redirect, no oversized answer (declared or streamed), no answer after the time limit', async () => {
  await assert.rejects(fetchTarget(target('/redirect'), local), /HTTP 302: redirect refused/);
  await assert.rejects(fetchTarget(target('/big-declared'), local), /above 1048576/);
  await assert.rejects(fetchTarget(target('/big-streamed'), local), /above 1048576 bytes/);
  await assert.rejects(fetchTarget(target('/slow'), local, { maxBytes: MAX_BYTES, timeoutMs: 100 }), /no answer within 100 ms/);
});

// The retention run splits a listing slice on exactly these three messages, as probeInvoker passes them on.
// owner-order: 2026-11-16
test('fetch: tooLargeOrSlow is true for the size and time errors of fetchTarget only', async () => {
  const message = async (p: string, limits?: { maxBytes: number; timeoutMs: number }) => `probe: ${await fetchTarget(target(p), local, limits).then(() => 'answered', (e: Error) => e.message)}`;
  for (const p of ['/big-declared', '/big-streamed']) assert.ok(tooLargeOrSlow(await message(p)), p);
  assert.ok(tooLargeOrSlow(await message('/slow', { maxBytes: MAX_BYTES, timeoutMs: 100 })));
  assert.ok(!tooLargeOrSlow(await message('/redirect')));
  for (const m of ['probe: Task timed out after 15.00 seconds', 'HTTP 502', 'answer is above 1048576 bytes', 'probe: refused: host x is not allowed', 'probe: no answer within 8000 ms; x']) assert.ok(!tooLargeOrSlow(m), m);
});

test('handler: certificate checked except for the private-address exception; refusals and failures throw and are logged without the query', async () => {
  const lines: string[] = [];
  const handler = probeHandler(() => probeConfig({ PROBE_DOMAIN: 'conference.example.com', PROBE_VPC_CIDR: '10.20.0.0/16', PROBE_CALLS: 'scaler', PROBE_CHAT_MESSAGE: 'null' }), local, (l) => lines.push(l));
  seen.length = 0;
  assert.equal((await handler({ url: `${H}/getMeetings?checksum=secretish`, method: 'GET' })).status, 200);
  assert.equal((await handler({ url: 'https://10.20.3.25:8443/bigbluebutton/api/getMeetings?checksum=secretish', method: 'GET' })).status, 200);
  assert.deepEqual(seen, [true, false]);
  // A host's own calls get HOST_TIMEOUT_MS (4 s), Scalelite's keep TIMEOUT_MS (8 s).
  const timeouts: number[] = [];
  const timed = probeHandler(() => config, (url, options, done) => { timeouts.push(options.timeout); return local(url, options, done); }, () => {});
  await timed({ url: `${H}/getMeetings?checksum=a`, method: 'GET' });
  await timed({ url: 'https://10.20.3.25:8443/bigbluebutton/api/getRecordings?checksum=a', method: 'GET' });
  await timed({ url: `${S}/getServers?checksum=a`, method: 'GET' });
  assert.deepEqual(timeouts, [HOST_TIMEOUT_MS, HOST_TIMEOUT_MS, TIMEOUT_MS]);
  assert.deepEqual([HOST_TIMEOUT_MS, TIMEOUT_MS], [4_000, 8_000]);
  await assert.rejects(handler({ url: 'https://evil.com/x?checksum=a', method: 'GET' }), Refused);
  const failing = probeHandler(() => config, (url, options, done) => local(new URL(`https://x/redirect${url.search}`), options, done), (l) => lines.push(l));
  await assert.rejects(failing({ url: `${H}/getRecordings?checksum=secretish`, method: 'GET' }), /redirect refused/);
  assert.ok(lines.some((l) => l === 'GET g1-2.bbb.conference.example.com/bigbluebutton/api/getRecordings: HTTP 302: redirect refused'));
  assert.ok(lines.some((l) => l.startsWith('refused: host evil.com')));
  assert.ok(lines.every((l) => !l.includes('secretish')), 'no checksum in the log');
  // The POST calls' signed URL is constant per secret: no line may carry a query at all.
  assert.equal((await handler({ url: `${S}/addServer?checksum=secretish`, method: 'POST', body: '{}' })).status, 200);
  assert.ok(lines.includes('POST scalelite.conference.example.com/scalelite/api/addServer: HTTP 200, 55 bytes'), lines.join('\n'));
  assert.deepEqual(lines.filter((l) => /\?|checksum/.test(l)), []);
  assert.throws(() => probeConfig({ PROBE_DOMAIN: 'x' }), /PROBE_VPC_CIDR, PROBE_CALLS, PROBE_CHAT_MESSAGE missing/);
  assert.throws(() => probeConfig({ PROBE_DOMAIN: 'x', PROBE_VPC_CIDR: '10.20.0.0', PROBE_CALLS: 'scaler', PROBE_CHAT_MESSAGE: 'null' }), /not an IPv4 CIDR/);
  assert.throws(() => probeConfig({ PROBE_DOMAIN: 'x', PROBE_VPC_CIDR: '10.20.0.0/16', PROBE_CALLS: 'all', PROBE_CHAT_MESSAGE: 'null' }), /PROBE_CALLS must be one of scaler, retention/);
  assert.equal(probeConfig({ PROBE_DOMAIN: 'x', PROBE_VPC_CIDR: '10.20.0.0/16', PROBE_CALLS: 'retention', PROBE_CHAT_MESSAGE: 'null' }).calls, 'retention');
});

// Scalelite 1.8.7 answers its management calls with each host's shared secret. None of
// it leaves the probe: not in an answer, a log line or an error, whatever the status or the form of the body.
// owner-order: 2026-11-15
test('handler: no host secret leaves the probe, in no answer, log line or error', async () => {
  const SECRET = 'host-shared-secret-5f0c1d';
  const host = (k: number) => ({ id: `srv-${k}`, url: `https://g1-${k}.bbb.conference.example.com/bigbluebutton/api`, secret: SECRET, tag: '', bbb_version: '4.0.2', state: 'enabled', load: 0.0, load_multiplier: '1.0', online: 'online' });
  const { secret: _, ...shown } = host(1);
  const lines: string[] = [];
  const handler = probeHandler(() => config, local, (l) => lines.push(l));
  const meetings = '<response><returncode>SUCCESS</returncode><meetings><meeting><moderatorPW>mp</moderatorPW></meeting></meetings></response>';
  const rows: { url: string; method: 'GET' | 'POST'; status: number; body: string; want: unknown }[] = [
    { url: `${S}/getServers?checksum=a`, method: 'GET', status: 200, body: JSON.stringify([host(1), host(2)]), want: [shown, { ...shown, id: 'srv-2', url: host(2).url }] },
    { url: `${S}/getServerInfo?id=srv-1&checksum=a`, method: 'GET', status: 200, body: JSON.stringify(host(1)), want: shown },
    { url: `${S}/addServer?checksum=a`, method: 'POST', status: 201, body: JSON.stringify(host(1)), want: shown },
    { url: `${S}/updateServer?checksum=a`, method: 'POST', status: 200, body: JSON.stringify(host(1)), want: shown },
    { url: `${S}/updateServer?checksum=a`, method: 'POST', status: 400, body: JSON.stringify({ error: 'x', server: { secret: SECRET, list: [{ secret: SECRET }] } }), want: { error: 'x', server: { list: [{}] } } },
    { url: `${S}/getServers?checksum=a`, method: 'GET', status: 404, body: '{"error":"No servers are configured"}', want: { error: 'No servers are configured' } },
    { url: `${S}/getServers?checksum=a`, method: 'GET', status: 200, body: ` <response><message>${SECRET}</message></response>`, want: `<!-- ${WITHHELD} -->` },
    { url: `${S}/getServers?checksum=a`, method: 'GET', status: 500, body: `{"secret":"${SECRET}"`, want: WITHHELD },
    // Not a Scalelite management call: passes as it came.
    { url: `${H}/getMeetings?checksum=a`, method: 'GET', status: 200, body: meetings, want: meetings },
  ];
  for (const row of rows) {
    canned = { status: row.status, body: row.body };
    const r = await handler({ url: row.url, method: row.method, ...(row.method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(r.status, row.status, row.url);
    assert.deepEqual(typeof row.want === 'string' ? r.body : JSON.parse(r.body), row.want, row.url);
    assert.ok(!JSON.stringify(r).includes(SECRET), `no secret in the answer to ${row.url}`);
  }
  // The scaler reads the stripped answers as before, and still tells a checksum error from a broken answer.
  canned = { status: 200, body: JSON.stringify([host(1)]) };
  assert.deepEqual(parseServers(200, (await handler({ url: `${S}/getServers?checksum=a`, method: 'GET' })).body), [{ id: 'srv-1', url: host(1).url, state: 'enabled', online: true, load: 0 }]);
  assert.throws(() => parseServers(200, `<!-- ${WITHHELD} -->`), /XML error/);
  assert.throws(() => parseServers(200, WITHHELD), /not JSON/);
  // An answer too large: the error names the size, never the body.
  canned = { status: 200, body: JSON.stringify([host(1)]) + ' '.repeat(MAX_BYTES) };
  const error = await handler({ url: `${S}/getServers?checksum=a`, method: 'GET' }).then(() => undefined, (e: Error) => e);
  assert.match(String(error?.message), /above 1048576 bytes/);
  assert.ok(!`${error?.message} ${error?.stack}`.includes(SECRET), 'no secret in the error');
  canned = undefined;
  assert.ok(lines.length >= rows.length + 2 && lines.every((l) => !l.includes(SECRET)), lines.join('\n'));
});

// The retention probe (PROBE_CALLS=retention) and the scaler's probe never allow each other's calls.
// owner-order: 2026-11-10 (recording retention as a scaler mode)
// owner-order: 2026-11-10 (recording files on EFS removed after retention)
const retention = { ...config, calls: 'retention' } as const;
const R = 'https://scalelite.conference.example.com/bigbluebutton/api';
const ID = `${'a'.repeat(40)}-1700000000000`;
const SUM = 'f'.repeat(64);
const okR = (url: string) => allow({ url, method: 'GET' }, retention);
const refusedR = (input: unknown, why: RegExp) => assert.throws(() => allow(input, retention), (e: Error) => e instanceof Refused && why.test(e.message));

test('retention probe: exactly getRecordings by a prefix of 1 to 40 hex digits and deleteRecordings of one recording, GET, SHA-256 checksum', () => {
  for (const p of [...'0123456789abcdef']) assert.equal(okR(`${R}/getRecordings?recordID=${p}&state=published%2Cunpublished&checksum=${SUM}`).method, 'GET');
  // The sub-prefixes of a slice too large or too slow, down to the 40 hex digits of one meeting.
  for (const p of ['a0', 'ff', '3c7', ID.slice(0, 40)]) assert.equal(okR(`${R}/getRecordings?recordID=${p}&state=published%2Cunpublished&checksum=${SUM}`).method, 'GET');
  assert.equal(okR(`${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}`).insecure, false);
  // Order of the parameters is free (the checksum covers what is sent); the hostname's case is normalized.
  okR(`https://SCALELITE.conference.example.com/bigbluebutton/api/deleteRecordings?checksum=${SUM}&recordID=${ID}`);
});

test('retention probe: refuses every other host, path, method, body, parameter, ID form and checksum', () => {
  // Every call of the scaler's probe.
  for (const c of ['getServers', 'getServerInfo']) refusedR({ url: `${S}/${c}?checksum=${SUM}`, method: 'GET' }, /not getRecordings or deleteRecordings/);
  for (const c of ['addServer', 'updateServer', 'deleteServer', 'panicServer']) refusedR({ url: `${S}/${c}?checksum=${SUM}`, method: 'POST', body: '{}' }, /GET without a body/);
  for (const c of ['getMeetings', 'getRecordings']) {
    refusedR({ url: `${H}/${c}?checksum=${SUM}`, method: 'GET' }, /host g1-2.bbb.conference.example.com is not allowed/);
    refusedR({ url: `https://10.20.3.25:8443/bigbluebutton/api/${c}?checksum=${SUM}`, method: 'GET' }, /host 10.20.3.25 is not allowed/);
  }
  // The other BigBlueButton API calls Scalelite answers, the recording writes among them.
  for (const c of ['create', 'join', 'end', 'getMeetings', 'getMeetingInfo', 'publishRecordings', 'updateRecordings', 'insertDocument', 'getRecordings/', 'deleteRecordings/x', '']) {
    refusedR({ url: `${R}/${c}?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /not getRecordings or deleteRecordings/);
  }
  refusedR({ url: `https://scalelite.conference.example.com/fsapi?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /not getRecordings or deleteRecordings/);
  // Method, body, port, host.
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'POST', body: '{}' }, /GET without a body/);
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'POST' }, /GET without a body/);
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'DELETE' }, /GET or POST/);
  refusedR({ url: `https://scalelite.conference.example.com:8443/bigbluebutton/api/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /port 443 only/);
  refusedR({ url: `https://scalelite.example.org/bigbluebutton/api/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /not allowed/);
  refusedR({ url: `http://scalelite.conference.example.com/bigbluebutton/api/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /https only/);
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}`, method: 'GET' }, /unsigned/);
  // More than one recording, other ID forms, extra or repeated parameters.
  for (const id of [`${ID},${ID.replace('a', 'b')}`, `${ID}%2C${ID.replace('a', 'b')}`, ID.toUpperCase(), ID.slice(1), `${ID}0`, 'a', '*', '%25', `${ID} `, '']) {
    refusedR({ url: `${R}/deleteRecordings?recordID=${id}&checksum=${SUM}`, method: 'GET' }, /recordID must be one recording ID/);
  }
  for (const p of ['', 'A', 'aB', 'g', '%', 'a,b', 'a%2Cb', 'a*', 'a-', `${ID.slice(0, 40)}0`, `${ID.slice(0, 40)}-`, ID]) {
    refusedR({ url: `${R}/getRecordings?recordID=${p}&state=published%2Cunpublished&checksum=${SUM}`, method: 'GET' }, /recordID must be 1 to 40 hex digits with state published,unpublished/);
  }
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /takes exactly recordID, checksum, each once/);
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&meetingID=x&checksum=${SUM}`, method: 'GET' }, /takes exactly/);
  refusedR({ url: `${R}/deleteRecordings?meetingID=x&checksum=${SUM}`, method: 'GET' }, /takes exactly/);
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}&checksum=${SUM}`, method: 'GET' }, /takes exactly/);
  refusedR({ url: `${R}/getRecordings?recordID=a&checksum=${SUM}`, method: 'GET' }, /takes exactly recordID, state, checksum/);
  refusedR({ url: `${R}/getRecordings?recordID=a&state=published%2Cunpublished&meta_x=1&checksum=${SUM}`, method: 'GET' }, /takes exactly/);
  for (const st of ['any', 'published', 'processing', 'published,unpublished,deleted']) {
    refusedR({ url: `${R}/getRecordings?recordID=a&state=${encodeURIComponent(st)}&checksum=${SUM}`, method: 'GET' }, /state must be published,unpublished/);
  }
  for (const sum of ['a', 'f'.repeat(40), 'f'.repeat(128), 'F'.repeat(64), `${'f'.repeat(63)}g`]) {
    refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${sum}`, method: 'GET' }, /checksum must be SHA-256 in hex/);
  }
});

test('retention probe: getRecordings of exactly one recording ID with state=deleted, nothing wider', () => {
  assert.equal(okR(`${R}/getRecordings?recordID=${ID}&state=deleted&checksum=${SUM}`).method, 'GET');
  okR(`${R}/getRecordings?state=deleted&checksum=${SUM}&recordID=${ID}`);
  for (const id of ['a', 'ab', '', `${ID},${ID.replace('a', 'b')}`, `${ID}%2C${ID.replace('a', 'b')}`, ID.slice(0, 40), `${ID}0`, ID.toUpperCase(), '*', '%25']) {
    refusedR({ url: `${R}/getRecordings?recordID=${id}&state=deleted&checksum=${SUM}`, method: 'GET' }, /recordID must be one recording ID with state deleted/);
  }
  for (const st of ['deleted,published', 'deleted,unpublished', 'Deleted', 'any', 'deleted ']) {
    refusedR({ url: `${R}/getRecordings?recordID=${ID}&state=${encodeURIComponent(st)}&checksum=${SUM}`, method: 'GET' }, /state must be published,unpublished or deleted/);
  }
  refusedR({ url: `${R}/getRecordings?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /takes exactly recordID, state, checksum/);
  refusedR({ url: `${R}/getRecordings?recordID=${ID}&state=deleted&state=deleted&checksum=${SUM}`, method: 'GET' }, /takes exactly/);
  refusedR({ url: `${R}/getRecordings?recordID=${ID}&state=deleted&meetingID=x&checksum=${SUM}`, method: 'GET' }, /takes exactly/);
  refusedR({ url: `${R}/getRecordings?recordID=${ID}&state=deleted&checksum=${'f'.repeat(40)}`, method: 'GET' }, /checksum must be SHA-256/);
  // deleteRecordings takes no state; the scaler's probe allows none of it.
  refusedR({ url: `${R}/deleteRecordings?recordID=${ID}&state=deleted&checksum=${SUM}`, method: 'GET' }, /takes exactly recordID, checksum, each once/);
  refused({ url: `${R}/getRecordings?recordID=${ID}&state=deleted&checksum=${SUM}`, method: 'GET' }, /not an allowed Scalelite call/);
});

test('the scaler\'s probe refuses the recording calls; a probe without a known allowlist refuses everything', () => {
  refused({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'GET' }, /not an allowed Scalelite call/);
  refused({ url: `${R}/getRecordings?recordID=a&state=published%2Cunpublished&checksum=${SUM}`, method: 'GET' }, /not an allowed Scalelite call/);
  assert.throws(() => allow({ url: `${S}/getServers?checksum=a`, method: 'GET' }, { ...config, calls: 'all' as never }), /no allowlist configured/);
});

test('retention handler on the local server: a deletion is fetched with the certificate checked and logged without its query; the scaler\'s calls are refused', async () => {
  const lines: string[] = [];
  const handler = probeHandler(() => probeConfig({ PROBE_DOMAIN: 'conference.example.com', PROBE_VPC_CIDR: '10.20.0.0/16', PROBE_CALLS: 'retention', PROBE_CHAT_MESSAGE: 'null' }), local, (l) => lines.push(l));
  seen.length = 0;
  const r = await handler({ url: `${R}/deleteRecordings?recordID=${ID}&checksum=${SUM}`, method: 'GET' });
  assert.deepEqual([r.status, JSON.parse(r.body).method, seen], [200, 'GET', [true]]);
  await assert.rejects(handler({ url: `${S}/updateServer?checksum=${SUM}`, method: 'POST', body: '{}' }), Refused);
  assert.ok(lines.includes('GET scalelite.conference.example.com/bigbluebutton/api/deleteRecordings: HTTP 200, 38 bytes'), lines.join('\n'));
  assert.deepEqual(lines.filter((l) => l.includes(ID) || l.includes(SUM)), []);
});

// M02, owner-order: 2026-11-18 (O-11): the one write the scaler's probe allows a host, with the configured text only.
test('sendChatMessage: only by name, GET, exactly meetingID, message and checksum, and only the configured message', () => {
  const MESSAGE = 'Maintenance notice: this server is being replaced.';
  const chat = { ...config, chatMessage: MESSAGE };
  const url = (q: string) => `${H}/sendChatMessage?${q}`;
  const sum = 'a'.repeat(64);
  const good = `meetingID=room-1&message=${encodeURIComponent(MESSAGE)}&checksum=${sum}`;
  assert.equal(allow({ url: url(good), method: 'GET' }, chat).insecure, false);
  const no = (input: unknown, c: typeof config | typeof chat, why: RegExp) => assert.throws(() => allow(input, c), (e: Error) => e instanceof Refused && why.test(e.message), JSON.stringify(input));
  no({ url: url(good), method: 'GET' }, config, /no chat message configured/);
  no({ url: url(good), method: 'POST', body: '{}' }, chat, /GET without a body/);
  no({ url: url(`meetingID=room-1&message=${encodeURIComponent('Click https:\/\/evil')}&checksum=${sum}`), method: 'GET' }, chat, /only the configured message/);
  no({ url: url(`meetingID=room-1&message=${encodeURIComponent(MESSAGE)}&userName=Admin&checksum=${sum}`), method: 'GET' }, chat, /exactly meetingID, message, checksum/);
  no({ url: url(`meetingID=room-1&meetingID=room-2&message=${encodeURIComponent(MESSAGE)}&checksum=${sum}`), method: 'GET' }, chat, /exactly meetingID, message, checksum/);
  no({ url: url(`meetingID=a,b&message=${encodeURIComponent(MESSAGE)}&checksum=${sum}`), method: 'GET' }, chat, /meetingID must be 2 to 256/);
  no({ url: url(`meetingID=room-1&message=${encodeURIComponent(MESSAGE)}&checksum=abc`), method: 'GET' }, chat, /SHA-256 in hex/);
  no({ url: `https://10.20.3.25:8443/bigbluebutton/api/sendChatMessage?${good}`, method: 'GET' }, chat, /not getMeetings or getRecordings/);
  no({ url: `https://scalelite.conference.example.com/bigbluebutton/api/sendChatMessage?${good}`, method: 'GET' }, chat, /not an allowed Scalelite call/);
  no({ url: url(good), method: 'GET' }, { ...chat, calls: 'retention' } as never, /host g1-2.bbb.conference.example.com is not allowed/);
  // The text comes from the environment as JSON, null or a string of 1 to 500 characters, never for the retention probe.
  const env = { PROBE_DOMAIN: 'x', PROBE_VPC_CIDR: '10.20.0.0/16', PROBE_CALLS: 'scaler' };
  assert.equal(probeConfig({ ...env, PROBE_CHAT_MESSAGE: JSON.stringify(MESSAGE) }).chatMessage, MESSAGE);
  assert.equal('chatMessage' in probeConfig({ ...env, PROBE_CHAT_MESSAGE: 'null' }), false);
  for (const bad of ['""', '42', 'not json', JSON.stringify('x'.repeat(501))]) assert.throws(() => probeConfig({ ...env, PROBE_CHAT_MESSAGE: bad }), /PROBE_CHAT_MESSAGE must be null or a JSON string/, bad);
  assert.throws(() => probeConfig({ ...env, PROBE_CALLS: 'retention', PROBE_CHAT_MESSAGE: JSON.stringify(MESSAGE) }), /only for PROBE_CALLS=scaler/);
});

// Regression (verification of !120): the URL parser sends ' in a query as %27, encodeURIComponent leaves it, so a
// notice with an apostrophe got checksumError. The schema allows every character below; each one goes through the
// probe to a host that checks the checksum over the query as it arrives.
test('sendChatMessage through the probe: the checksum holds for every character the schema allows, the apostrophe included', async () => {
  const env = { PROBE_DOMAIN: 'conference.example.com', PROBE_VPC_CIDR: '10.20.0.0/16', PROBE_CALLS: 'scaler' };
  const meetingIds = ['room-1', "Bob's room (2)!", 'a*b~c'];
  for (const message of ["Maintenance: the server's being replaced.", 'Wartung! (bitte) *neu* starten ~ jetzt', "'!()*~-_.", 'Ä & "x" #1 %20 + = ? ; : , [ ] { } | ^ ` $']) {
    const handler = probeHandler(() => probeConfig({ ...env, PROBE_CHAT_MESSAGE: JSON.stringify(message) }), local, () => {});
    for (const meetingId of meetingIds) {
      const r = await handler({ url: chatCall(H, BBB_SECRET, meetingId, message), method: 'GET' });
      assert.equal(parseChatSent(r.body), 'sent', `${message} / ${meetingId}: ${r.body}`);
    }
  }
});
