// FAIL-1, opt-in (--allow host-failure): one BigBlueButton host with a test meeting is ended, then a NEW meeting must
// open on a surviving host within 5 minutes; the run then waits for the slot's replacement and reports it. The meeting
// of the ended host is reported as lost, not counted as a failure.
//
// Hosts are told apart by instance ID, never by name: the slot's replacement carries the ended host's name again. A
// surviving host is an instance that ran before the end and still runs with the same ID in its slot. Every try opens a
// room of its own (Scalelite keeps a meeting on the server it was first placed on), and the rooms FAIL-1 made are
// deleted at the end.
//
// Guards: no meeting may run when FAIL-1 begins, and right before the end of the host only the suite's own test
// meeting (by room name and by a creation time after FAIL-1 began). The host is found by its slot: the first label of
// the client's host name (gN-k.bbb.<domain>, both lines of this repository) is the instance's tag bbb:slot. Exactly
// one running instance of hosts.ec2Filter must carry it, in aws.account, and never a TURN host (tag bbb:role turn).
// shortcut: the slot tag is this repository's convention; another platform needs its own way from host name to
// instance, when the suite serves one.
import type { Browser, Page } from 'playwright';
import type { Meeting, ScaleliteApi } from '../core/bbb-api.ts';
import { type CheckResult, result } from '../core/check.ts';
import { waitForClient } from '../core/client.ts';
import { ensureRoom, glApi, signIn, startMeeting } from '../core/greenlight.ts';
import type { Target } from '../core/target.ts';

const ID = 'FAIL-1';
export const TITLE = 'host failure: new meetings start on another host';
export const FAIL_ROOM = 'acceptance-fail1';
/** Prefix of the rooms of the tries after the end of the host: one room per try, named with the run and the try. */
export const AFTER_ROOM = 'acceptance-fail1-after';
export const afterRoom = (run: string, attempt: number): string => `${AFTER_ROOM}-${run}-${attempt}`;
export const LIMIT_MS = 5 * 60_000;
/** The hosts' clocks may run behind this machine's: a meeting created up to this long before FAIL-1 began is its own. */
export const CLOCK_SLACK_MS = 60_000;

export interface Host {
  id: string;
  state?: string;
  /** tag bbb:slot */
  slot?: string;
  /** tag bbb:role (turn on a TURN host) */
  role?: string;
  /** the reservation's account */
  ownerId?: string;
  /** the instance's Auto Scaling lifecycle state; only InService serves meetings (Warmed:* is a warm pool's warm-up) */
  lifecycle?: string;
}

/**
 * Pure: an instance that serves the stage: running, with a slot tag, and InService in its Auto Scaling group. A warm
 * pool instance runs with the slot tag while it warms up, but it serves no meeting; it must never count as a host.
 */
export const serves = (h: Host): boolean => h.state === 'running' && !!h.slot && h.lifecycle === 'InService';

/** Pure: a meeting of FAIL-1 itself: one of its rooms, created after FAIL-1 began (less the clock slack). */
export const isOwn = (m: Pick<Meeting, 'meetingName' | 'createTime'>, startedAt: number): boolean => (m.meetingName === FAIL_ROOM || m.meetingName.startsWith(`${AFTER_ROOM}-`)) && m.createTime >= startedAt - CLOCK_SLACK_MS;

/** Pure: before the end of the host no try room exists yet, so only the meeting of FAIL_ROOM is FAIL-1's own. */
export const isOwnBeforeEnd = (m: Pick<Meeting, 'meetingName' | 'createTime'>, startedAt: number): boolean => m.meetingName === FAIL_ROOM && m.createTime >= startedAt - CLOCK_SLACK_MS;

/** Pure: the slot a host name names (its first label). */
export const slotOf = (host: string): string => host.split('.')[0];

/** Pure: the one serving slot host of `slot` in `account`; otherwise why there is none. */
export function pickSlotInstance(hosts: Host[], slot: string, account: string): { id: string } | { problem: string } {
  const hit = hosts.filter((h) => h.slot === slot && serves(h));
  if (hit.length !== 1) return { problem: `${hit.length} serving instances carry the slot tag ${slot}; FAIL-1 ends exactly one` };
  const [h] = hit;
  if (h.role === 'turn') return { problem: `the instance of ${slot} is a TURN host` };
  if (h.ownerId !== account) return { problem: `the instance of ${slot} is not in aws.account` };
  return { id: h.id };
}

/** Pure: the serving instance behind a client host name now, and whether it is a survivor (served before the end, same ID). */
export function placedOn(hosts: Host[], host: string, survivors: string[]): { id?: string; survivor: boolean } {
  const hit = hosts.filter((h) => h.slot === slotOf(host) && serves(h));
  const id = hit.length === 1 ? hit[0].id : undefined;
  return { id, survivor: !!id && survivors.includes(id) };
}

export interface Fail1Facts {
  hostsBefore: number;
  failedHost?: string;
  /** the instance ID of the ended host */
  failedId?: string;
  terminated: boolean;
  /** ms from the end of the host to the first new meeting whose client opened on a surviving host */
  afterMs?: number;
  newHost?: string;
  /** the instance ID behind newHost, one of the survivors */
  newId?: string;
  /** the instance IDs that ran before the end, the ended one left out */
  survivors?: string[];
  /** tries whose client opened on the ended host's name or on an instance that is not a survivor */
  notSurvivor?: number;
  attempts: number;
  lostStillListed?: boolean;
  /** ms from the end of the host until its slot ran a new instance; undefined: none within the wait */
  replacedMs?: number;
  replaceWaitMs?: number;
}

/** Pure: the verdict. A new meeting on the ended host's name does not count, nor one after the limit. */
export function judgeFail1(f: Fail1Facts, limitMs = LIMIT_MS): CheckResult {
  const m: Record<string, string | number | boolean> = { 'hosts before': f.hostsBefore, 'ended host': f.failedHost ?? 'none', attempts: f.attempts };
  if (f.lostStillListed !== undefined) m['lost meeting still listed by getMeetings'] = f.lostStillListed;
  if (!f.terminated || !f.failedHost) return result(ID, TITLE, 'full', 'error', 'no host was ended', m);
  m['lost meeting'] = `${FAIL_ROOM} on the ended host (counted as lost, not as a failure)`;
  if (f.newHost) m['new meeting on'] = `${f.newHost} (a surviving instance)`;
  if (f.afterMs !== undefined) m['new meeting after, s'] = Math.round(f.afterMs / 1000);
  if (f.notSurvivor) m['tries placed on no surviving instance'] = f.notSurvivor;
  if (f.replaceWaitMs !== undefined) m['replacement of the slot'] = f.replacedMs === undefined ? `none within ${Math.round(f.replaceWaitMs / 60_000)} min` : `after ${Math.round(f.replacedMs / 1000)} s`;
  const ok = !!f.newId && f.newId !== f.failedId && (f.survivors ?? []).includes(f.newId) && f.afterMs !== undefined && f.afterMs <= limitMs;
  return result(ID, TITLE, 'full', ok ? 'pass' : 'fail', ok ? undefined : `no new meeting opened on a surviving host within ${limitMs / 60_000} min after the host was ended`, m);
}

/** What FAIL-1 does to the world, so that a test can run it with stand-ins. */
export interface FailDeps {
  meetings(): Promise<Meeting[]>;
  end(meetingID: string): Promise<unknown>;
  /** The running instances of hosts.ec2Filter that carry a slot tag, with their tags, account and Auto Scaling lifecycle state. */
  hosts(): Promise<Host[]>;
  terminate(id: string): Promise<void>;
  /** Starts the meeting of `room` (made when missing) as the administrator; resolves with the host of its client once it opened. */
  open(room: string, timeoutMs: number): Promise<string>;
  /** Deletes the rooms open() made, then closes the browser context. */
  close(): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const skipFail1 = (reason: string): CheckResult => result(ID, TITLE, 'full', 'skip', reason);

export async function failureCheck(o: { account: string; deps: FailDeps; log: (m: string) => void; limitMs?: number; replaceWaitMs?: number; pollMs?: number }): Promise<CheckResult> {
  const d = o.deps;
  const limitMs = o.limitMs ?? LIMIT_MS;
  const pollMs = o.pollMs ?? 20_000;
  const startedAt = d.now();
  try {
    const running = await d.meetings();
    if (running.length) return skipFail1(`${running.length} meeting(s) run on the stage; FAIL-1 ends a host only while none runs`);
    const before = (await d.hosts()).filter(serves);
    if (before.length < 2) {
      return skipFail1(`${before.length} BigBlueButton host(s) serve (InService; a warm-pool instance in its warm-up does not count); a new meeting could only come on the ended host's replacement, so FAIL-1 needs at least 2 serving hosts (raise bbb.minHosts for the run)`);
    }
    const facts: Fail1Facts = { hostsBefore: before.length, terminated: false, attempts: 0 };
    const host = await d.open(FAIL_ROOM, 120_000);
    const slot = slotOf(host);
    const pick = pickSlotInstance(before, slot, o.account);
    if ('problem' in pick) throw new Error(pick.problem);
    // Read again right before the end of the host: only FAIL-1's own meeting may run.
    const now = await d.meetings();
    const others = now.filter((m) => !isOwnBeforeEnd(m, startedAt));
    if (others.length) return skipFail1(`${others.length} meeting(s) of others started; no host was ended`);
    if (!now.some((m) => m.meetingName === FAIL_ROOM)) throw new Error(`getMeetings does not list the meeting of ${FAIL_ROOM}`);
    o.log(`FAIL-1: ending the host of ${FAIL_ROOM} (${host}, 1 of ${before.length} hosts)`);
    await d.terminate(pick.id);
    const endedAt = d.now();
    facts.terminated = true;
    facts.failedHost = host;
    facts.failedId = pick.id;
    facts.survivors = before.map((h) => h.id).filter((id) => id !== pick.id);
    facts.notSurvivor = 0;
    const run = startedAt.toString(36);
    while (d.now() - endedAt <= limitMs && !facts.newId) {
      facts.attempts++;
      const room = afterRoom(run, facts.attempts);
      const h = await d.open(room, 60_000).catch(() => undefined);
      const on = h ? placedOn(await d.hosts().catch(() => [] as Host[]), h, facts.survivors) : undefined;
      if (h && on?.survivor) {
        facts.newHost = h;
        facts.newId = on.id;
        facts.afterMs = d.now() - endedAt;
      } else {
        if (h) facts.notSurvivor++;
        // The try's meeting is ended; the next try opens a room of its own, so that it is placed anew.
        for (const m of (await d.meetings().catch(() => [] as Meeting[])).filter((x) => x.meetingName === room && isOwn(x, startedAt))) await d.end(m.meetingID).catch(() => false);
        await d.sleep(pollMs);
      }
    }
    facts.lostStillListed = (await d.meetings().catch(() => [] as Meeting[])).some((m) => m.meetingName === FAIL_ROOM && isOwn(m, startedAt));
    // The slot's replacement: the product's own reaction, reported (the scaler may also release the slot).
    facts.replaceWaitMs = o.replaceWaitMs ?? 20 * 60_000;
    while (d.now() - endedAt <= facts.replaceWaitMs) {
      const again = (await d.hosts().catch(() => [] as Host[])).some((h) => h.slot === slot && serves(h) && h.id !== pick.id);
      if (again) {
        facts.replacedMs = d.now() - endedAt;
        break;
      }
      await d.sleep(30_000);
    }
    return judgeFail1(facts, limitMs);
  } finally {
    // Only FAIL-1's own meetings are ended.
    for (const m of (await d.meetings().catch(() => [] as Meeting[])).filter((x) => isOwn(x, startedAt))) await d.end(m.meetingID).catch(() => false);
    await d.close();
  }
}

/** The real FailDeps: Scalelite, EC2 in the target's region, and a signed-in browser context of the administrator. */
export async function liveDeps(browser: Browser, target: Target, admin: { email: string; password: string }, api: ScaleliteApi): Promise<FailDeps> {
  const aws = target.aws as NonNullable<Target['aws']>;
  const filter = target.hosts?.ec2Filter ?? [];
  // Loaded here, as in observability.ts: a run without aws never needs the SDK.
  const { EC2Client, DescribeInstancesCommand, TerminateInstancesCommand } = await import('@aws-sdk/client-ec2');
  const ec2 = new EC2Client({ region: aws.region });
  const { AutoScalingClient, DescribeAutoScalingInstancesCommand } = await import('@aws-sdk/client-auto-scaling');
  const asg = new AutoScalingClient({ region: aws.region });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pages: Page[] = [];
  const rooms = new Map<string, string>();
  let signedIn = false;
  const origin = target.greenlight.url;
  return {
    meetings: () => api.meetings(),
    end: (id) => api.end(id),
    async hosts() {
      const filters = [...filter.map((x) => ({ Name: x.name, Values: x.values })), { Name: 'tag-key', Values: ['bbb:slot'] }, { Name: 'instance-state-name', Values: ['running'] }];
      const r = await ec2.send(new DescribeInstancesCommand({ Filters: filters }));
      const found: Host[] = (r.Reservations ?? []).flatMap((res) => (res.Instances ?? []).map((i) => {
        const tag = (k: string) => i.Tags?.find((t) => t.Key === k)?.Value;
        return { id: i.InstanceId as string, state: i.State?.Name, slot: tag('bbb:slot'), role: tag('bbb:role'), ownerId: res.OwnerId };
      }));
      // Each instance's Auto Scaling lifecycle state: only InService serves (a warm-pool instance warms up running).
      for (let k = 0; k < found.length; k += 50) {
        const a = await asg.send(new DescribeAutoScalingInstancesCommand({ InstanceIds: found.slice(k, k + 50).map((h) => h.id) }));
        for (const x of a.AutoScalingInstances ?? []) {
          const h = found.find((y) => y.id === x.InstanceId);
          if (h) h.lifecycle = x.LifecycleState;
        }
      }
      return found;
    },
    async terminate(id) {
      await ec2.send(new TerminateInstancesCommand({ InstanceIds: [id] }));
    },
    async open(room, timeoutMs) {
      const page = await ctx.newPage();
      pages.push(page);
      if (!signedIn) {
        if ((await signIn(page, origin, admin.email, admin.password)) !== 200) throw new Error('Greenlight sign-in failed');
        signedIn = true;
      } else {
        // A new page is about:blank: Greenlight's API is called from its document, so the page must be on Greenlight
        // first (without this every try after the first failed in the browser and never reached Greenlight, test1
        // 2026-11-20).
        await page.goto(`${origin}/`);
      }
      if (!rooms.has(room)) rooms.set(room, (await ensureRoom(page, room)).friendlyId);
      await startMeeting(page, origin, rooms.get(room) as string, timeoutMs);
      await waitForClient(page, timeoutMs);
      return new URL(page.url()).host;
    },
    async close() {
      // The rooms FAIL-1 made (by name prefix; ensureRoom reuses an existing room of the same name) are deleted,
      // from a page on Greenlight's origin (the others show a client).
      const after = [...rooms].filter(([name]) => name.startsWith(`${AFTER_ROOM}-`));
      if (after.length) {
        const page = await ctx.newPage();
        await page.goto(`${origin}/`).catch(() => undefined);
        for (const [, friendlyId] of after) await glApi(page, 'DELETE', `rooms/${friendlyId}.json`).catch(() => undefined);
      }
      await ctx.close();
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}
