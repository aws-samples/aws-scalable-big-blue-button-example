// Landing S1-05b: the prefix list bbb-<stage>-own-hosts. The target from EC2's instances (src/prefix-list.ts), the
// change within MaxEntries, and syncOwnHosts (src/act.ts) against the fake EC2 of fake-cloud.ts with its
// ModifyManagedPrefixList semantics: CurrentVersion, MaxEntries, a list still busy, someone else changing it.
// owner-order: 2026-11-24 (S1 landing plan approved by the owner, landing S1-05b)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncOwnHosts } from '../../src/act.ts';
import { runScaler } from '../../src/handlers/scaler.ts';
import { ownHostsDrift, ownHostsTarget, ownHostsWithoutIpv4, planOwnHosts } from '../../src/prefix-list.ts';
import type { OwnHostInstance } from '../../src/prefix-list.ts';
import { ENV, FakeCloud } from './fake-cloud.ts';
import { params } from '../scaler-world.ts';

const host = (id: string, ip: string | undefined, tags: Record<string, string>, state = 'running'): OwnHostInstance => ({
  InstanceId: id, State: { Name: state }, ...(ip ? { PublicIpAddress: ip } : {}), Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
});
const slot = (id: string, ip: string | undefined, s = 'g1-1', state = 'running') => host(id, ip, { 'bbb:slot': s }, state);
const turn = (id: string, ip: string | undefined, state = 'running') => host(id, ip, { 'bbb:role': 'turn' }, state);

test('target: running and pending slot and TURN hosts with a public IPv4, TURN first; no address, stopped or foreign is left out', () => {
  const log: string[] = [];
  const target = ownHostsTarget([
    slot('i-b', '203.0.113.9', 'g1-2'),
    turn('i-t2', '203.0.113.99'),
    slot('i-a', '203.0.113.4', 'g1-1', 'pending'),
    slot('i-n', undefined, 'g1-3'),
    turn('i-t1', '198.51.100.2'),
    slot('i-s', '203.0.113.5', 'g1-4', 'stopping'),
    host('i-x', '192.0.2.1', { 'bbb:role': 'loadtest' }),
    host('i-y', '192.0.2.2', {}),
    slot('i-z', 'not-an-ip', 'g2-1'),
    slot('i-b', '203.0.113.9', 'g1-2'),
  ], (l) => log.push(l));
  assert.deepEqual(target, [
    { cidr: '198.51.100.2/32', description: 'turn i-t1' },
    { cidr: '203.0.113.99/32', description: 'turn i-t2' },
    { cidr: '203.0.113.4/32', description: 'g1-1 i-a' },
    { cidr: '203.0.113.9/32', description: 'g1-2 i-b' },
  ]);
  assert.deepEqual(log, ['own hosts: g1-3 i-n has no public IPv4 yet, not in the list', 'own hosts: g2-1 i-z has no public IPv4 yet, not in the list']);
});

// Landing E12b: the hosts the target leaves out for lack of an address, counted (metric NodesWithoutExternalIp of eks).
test('without IPv4: running and pending slot and TURN hosts without a valid public IPv4 count; stopped, foreign and addressed ones do not', () => {
  assert.equal(ownHostsWithoutIpv4([
    slot('i-b', '203.0.113.9', 'g1-2'),
    slot('i-n', undefined, 'g1-3'),
    slot('i-p', undefined, 'g1-4', 'pending'),
    turn('i-t', undefined),
    slot('i-z', 'not-an-ip', 'g2-1'),
    slot('i-s', undefined, 'g1-5', 'shutting-down'),
    host('i-x', undefined, { 'bbb:role': 'loadtest' }),
    host('i-y', undefined, {}),
  ]), 4);
  assert.equal(ownHostsWithoutIpv4([slot('i-b', '203.0.113.9'), turn('i-t', '198.51.100.2')]), 0);
  assert.equal(ownHostsWithoutIpv4([]), 0);
});

test('plan: stale entries go, kept ones stay, new ones fill the room up to MaxEntries; the rest is missing and counts as drift', () => {
  const t = ownHostsTarget([turn('i-t', '203.0.113.9'), slot('i-1', '203.0.113.1'), slot('i-2', '203.0.113.2', 'g1-2'), slot('i-3', '203.0.113.3', 'g1-3')]);
  assert.deepEqual(planOwnHosts([], t, 32), { add: t, remove: [], missing: [] });
  // A host that left (stale) and one kept; the list is full at 3.
  const full = planOwnHosts(['203.0.113.2/32', '192.0.2.200/32', '203.0.113.3/32'], t, 3);
  assert.deepEqual(full.remove, ['192.0.2.200/32']);
  assert.deepEqual(full.add.map((e) => e.cidr), ['203.0.113.9/32'], 'one place free after the stale entry: the TURN host first');
  assert.deepEqual(full.missing.map((e) => e.cidr), ['203.0.113.1/32']);
  assert.deepEqual(planOwnHosts(t.map((e) => e.cidr), t, 4), { add: [], remove: [], missing: [] });
  assert.deepEqual(planOwnHosts(['203.0.113.2/32', '203.0.113.3/32'], t, 1).add, [], 'over the size already: nothing added, nothing kept entry removed');
  assert.equal(ownHostsDrift(['203.0.113.2/32', '192.0.2.200/32'], t), 4);
  assert.equal(ownHostsDrift(t.map((e) => e.cidr), t), 0);
});

const cloudWith = (entries: Record<string, string>, maxEntries = 32) => {
  const c = new FakeCloud([{ slot: 'g1-1', az: 'eu-central-1a' }], () => 0.5);
  for (const [cidr, d] of Object.entries(entries)) c.ownHosts.entries.set(cidr, d);
  c.ownHosts.maxEntries = maxEntries;
  return c;
};
const sync = (c: FakeCloud, t: ReturnType<typeof ownHostsTarget>, log: string[] = []) => syncOwnHosts({ ec2: c.ec2, log: (l) => log.push(l) }, ENV.OWN_HOSTS_LIST_ID, t);

test('sync: one ModifyManagedPrefixList with the version read before it; nothing to change is no call; stale entries removed', async () => {
  const c = cloudWith({ '192.0.2.200/32': 'g1-9 i-gone' });
  const t = ownHostsTarget([turn('i-t', '198.51.100.1'), slot('i-1', '203.0.113.1')]);
  assert.deepEqual(await sync(c, t), { drift: 0 });
  assert.deepEqual(c.listChanges, [{ version: 2, add: ['198.51.100.1/32', '203.0.113.1/32'], remove: ['192.0.2.200/32'], at: c.now }]);
  assert.deepEqual([...c.ownHosts.entries], [['198.51.100.1/32', 'turn i-t'], ['203.0.113.1/32', 'g1-1 i-1']]);
  const calls = c.calls.length;
  assert.deepEqual(await sync(c, t), { drift: 0 });
  assert.deepEqual(c.calls.slice(calls), ['DescribeManagedPrefixListsCommand', 'GetManagedPrefixListEntriesCommand'], 'in step: read only');
});

// Verifier mutant V7 of MR !132: a scaler that reads only the first page would add listed hosts again (refused) and
// never remove a stale entry on a later page.
test('sync: GetManagedPrefixListEntries is read page by page (NextToken) until the last page', async () => {
  const hosts = [1, 2, 3, 4, 5, 6].map((n) => slot(`i-${n}`, `203.0.113.${n}`, `g1-${n}`));
  const c = cloudWith({ ...Object.fromEntries(hosts.map((h) => [`${h.PublicIpAddress}/32`, `listed ${h.InstanceId}`])), '192.0.2.200/32': 'g1-9 i-gone' });
  c.ownHosts.pageSize = 3;
  assert.deepEqual(await sync(c, ownHostsTarget(hosts)), { drift: 0 });
  assert.equal(c.calls.filter((n) => n === 'GetManagedPrefixListEntriesCommand').length, 3, 'seven entries, three per page');
  assert.deepEqual(c.listChanges.map((x) => [x.add, x.remove]), [[[], ['192.0.2.200/32']]], 'only the stale entry of the last page goes');
});

test('sync: the list at its MaxEntries takes what fits, logs the rest and reports it as drift; no refused call', async () => {
  const c = cloudWith({}, 2);
  const log: string[] = [];
  const t = ownHostsTarget([turn('i-t', '203.0.113.9'), slot('i-1', '203.0.113.1'), slot('i-2', '203.0.113.2', 'g1-2')]);
  assert.deepEqual(await sync(c, t, log), { drift: 1 });
  assert.deepEqual([...c.ownHosts.entries.keys()], ['203.0.113.9/32', '203.0.113.1/32']);
  assert.ok(log.includes(`own hosts: 1 address(es) do not fit into ${ENV.OWN_HOSTS_LIST_ID} (MaxEntries 2): g1-2 i-2`), log.join('\n'));
  assert.deepEqual(await sync(c, t, log), { drift: 1 }, 'full and nothing stale: no change, still drift');
  assert.equal(c.listChanges.length, 1);
});

test('sync: someone else changed the list after the read (CurrentVersion refused): read again, compute again, send once more', async () => {
  const c = cloudWith({});
  const log: string[] = [];
  let other = true;
  c.onModify = () => {
    if (!other) return;
    other = false;
    // By hand, between the scaler's read and its change: a new version with one of the target's addresses already in.
    c.ownHosts.entries.set('203.0.113.1/32', 'by hand');
    c.ownHosts.version++;
  };
  const t = ownHostsTarget([turn('i-t', '198.51.100.1'), slot('i-1', '203.0.113.1')]);
  assert.deepEqual(await sync(c, t, log), { drift: 0 });
  assert.deepEqual(c.listChanges.map((x) => [x.version, x.add]), [[3, ['198.51.100.1/32']]], 'the second try adds only what is still missing');
  assert.ok(log.some((l) => l.includes('changed from version 1 to 2 meanwhile')), log.join('\n'));
});

test('sync: a refusal while the version stays, or a second refusal, is the run\'s error with the drift; a busy list waits; a failed read throws', async () => {
  const t = ownHostsTarget([slot('i-1', '203.0.113.1')]);
  // Refused for another reason (the version did not move): no second try.
  const refused = cloudWith({});
  const send = refused.ec2.send;
  refused.ec2.send = async (cmd: any) => {
    if (cmd.constructor.name === 'ModifyManagedPrefixListCommand') throw Object.assign(new Error('You are not authorized'), { name: 'UnauthorizedOperation' });
    return send(cmd);
  };
  assert.deepEqual(await sync(refused, t), { drift: 1, error: 'ModifyManagedPrefixList pl-0123456789abcdef0: You are not authorized' });
  assert.equal(refused.calls.filter((x) => x === 'DescribeManagedPrefixListsCommand').length, 2, 'read again once to see whether the version moved');
  const twice = cloudWith({});
  twice.onModify = () => { twice.ownHosts.version++; };
  const t2 = await sync(twice, t);
  assert.equal(t2.drift, 1);
  assert.match(t2.error ?? '', /not the current version/);
  assert.equal(twice.calls.filter((x) => x === 'ModifyManagedPrefixListCommand').length, 2, 'one retry, not more');
  const busy = cloudWith({ '192.0.2.200/32': 'g1-9 i-gone' });
  busy.ownHosts.state = 'modify-in-progress';
  const log: string[] = [];
  assert.deepEqual(await sync(busy, t, log), { drift: 2 });
  assert.equal(busy.calls.filter((x) => x === 'ModifyManagedPrefixListCommand').length, 0);
  assert.ok(log.includes(`own hosts: ${ENV.OWN_HOSTS_LIST_ID} is modify-in-progress, left for the next run`));
  await assert.rejects(syncOwnHosts({ ec2: busy.ec2, log: () => {} }, 'pl-00000000000000000', t), /pl-00000000000000000/);
  const none = { ec2: { send: async () => ({ PrefixLists: [] }) }, log: () => {} };
  await assert.rejects(syncOwnHosts(none as any, ENV.OWN_HOSTS_LIST_ID, t), /prefix list pl-0123456789abcdef0 not found/);
});

test('handler: a failed list read fails the run after every step, and the drift metric is left out, never 0', async () => {
  const c = new FakeCloud([{ slot: 'g1-1', az: 'eu-central-1a' }], () => 0.5);
  const send = c.ec2.send;
  c.ec2.send = async (cmd: any) => {
    if (cmd.constructor.name === 'DescribeManagedPrefixListsCommand') throw Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation' });
    return send(cmd);
  };
  await assert.rejects(runScaler({}, () => 50_000, { env: ENV, params: params({ maxHosts: 1 }) }, c.deps()), /1 step\(s\) failed: own hosts: not authorized/);
  assert.equal(c.groups.values().next().value!.desired, 1, 'the scaling step went out');
  assert.equal(c.metrics.length, 1);
  assert.ok(c.metrics[0].some((m) => m.MetricName === 'ScalerHeartbeat'));
  assert.ok(!c.metrics[0].some((m) => m.MetricName === 'OwnHostsDrift'));
});
