// The acceptance suite's one entry point.
//
//   node src/cli.ts --target <name> --tier smoke|full|load --out <dir> [--steps 10,25,50,100,200]
//                   [--allow mail] [--allow host-failure]
//
// smoke: reach, TLS, Greenlight sign-in and room, a meeting with a moderator and a guest (join, audio, camera, chat,
// end). full: smoke and the full checks: inside the meeting recording, screen sharing, presentation and its export,
// whiteboard, poll, shared notes and breakout rooms; after it the callbacks and the recording chain (up to 15 min of
// processing) and the security headers (L2c to L2e add the rest). load: full, then the
// distributed load run on Fargate (src/load/orchestrate.ts; the generator stack must be deployed, cdk/README.md).
// --allow adds a check that changes the deployment, in any tier: mail (MAIL-1, one password-reset mail to the
// administrator) and host-failure (FAIL-1, ends one BigBlueButton host, last of all). Writes report.json, report.md and report.html into --out; exit 0 when no check failed or erred.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type Browser, chromium, type Page } from 'playwright';
import { breakoutCheck } from './checks/breakout.ts';
import { callbacksWithoutRecording, judgeCallbacks, processingCount, raisedAfter } from './checks/callbacks.ts';
import { chatCheck } from './checks/chat.ts';
import { greenlightCheck, ROOM } from './checks/greenlight.ts';
import { headersCheck } from './checks/headers.ts';
import { negativeCheck } from './checks/negative.ts';
import { observabilityCheck } from './checks/observability.ts';
import { platformCheck } from './checks/platform.ts';
import { turnCheck } from './checks/turn.ts';
import { closeMeeting, GUEST_NAME, notReached, openMeeting, runMeeting, type Session } from './checks/meeting.ts';
import { notesCheck } from './checks/notes.ts';
import { pollCheck } from './checks/poll.ts';
import { exportCheck, presentationCheck } from './checks/presentation.ts';
import { failureCheck, liveDeps, skipFail1 } from './checks/failure.ts';
import { mailCheck } from './checks/mail.ts';
import { reach } from './checks/reach.ts';
import { greenlightRecordingCheck, judgeRecordingStartStop, playbackCheck, processingCheck, processingWithoutMeeting, type RecordingRun, startRecording, stopRecording } from './checks/recording.ts';
import { screenShareCheck } from './checks/screenshare.ts';
import { tlsCheck } from './checks/tls.ts';
import { whiteboardCheck } from './checks/whiteboard.ts';
import { ScaleliteApi } from './core/bbb-api.ts';
import { type CheckResult, errored, inTier, result, type Tier } from './core/check.ts';
import { recordPeerConnections } from './core/client.ts';
import { Evidence } from './core/evidence.ts';
import { signOut } from './core/greenlight.ts';
import { tempFakeMedia } from './core/media.ts';
import { Redactor } from './core/redact.ts';
import { writeReport } from './core/report.ts';
import { resolveAdmin, resolveSecret } from './core/secrets.ts';
import { loadTarget } from './core/target.ts';

const { values: a } = parseArgs({
  options: {
    target: { type: 'string' },
    tier: { type: 'string', default: 'smoke' },
    out: { type: 'string' },
    steps: { type: 'string' },
    allow: { type: 'string', multiple: true, default: [] },
  },
});
const ALLOW = ['mail', 'host-failure'];
const allow = new Set(a.allow);
const tier = a.tier as Tier;
if (!a.target || !a.out || !['smoke', 'full', 'load'].includes(tier) || [...allow].some((x) => !ALLOW.includes(x))) {
  console.error('usage: node src/cli.ts --target <name> --tier smoke|full|load --out <dir> [--steps 10,25,50,100,200] [--allow mail] [--allow host-failure]');
  process.exit(2);
}
const out = a.out;
mkdirSync(out, { recursive: true });
const redactor = new Redactor();
const log = (...m: unknown[]) => console.log(redactor.text(m.join(' ')));
const startedAt = new Date().toISOString();
const runId = `acc-${Date.now().toString(36)}`;
const notes: string[] = [];
const checks: CheckResult[] = [];

/** Stops the run before any check with one redacted line per problem (no stack, no quoted secret), exit 2. */
const abort = (e: unknown): never => {
  console.error(redactor.text(`acceptance: ${(e as Error)?.message ?? e}`));
  process.exit(2);
};

const { target, converted } = (() => {
  try {
    return loadTarget(a.target);
  } catch (e) {
    return abort(e);
  }
})();
if (converted) notes.push(`acceptance/config/${a.target}.json is version 1; read as version 2 (convert it: acceptance/README.md)`);
const platform = target.platform ?? 'ecs';
notes.push(`platform ${platform}: its platform checks come with a later version`);
const host = (url: string) => new URL(url).host;
// A feature the target does not name is on; recordings start unpublished unless the target says otherwise.
const features = { recording: true, recordingDefault: 'unpublished' as const, breakout: true, sharedNotes: true, ...target.features };
const full = inTier('full', tier);
const disabled = (id: string, title: string) => result(id, title, 'full', 'skip', 'disabled in target');
/** Runs one check; a throw becomes its error result, so one broken step never hides the others. */
const attempt = async (id: string, title: string, f: () => Promise<CheckResult>) => f().catch((e) => errored(id, title, 'full', e));

const admin = await resolveAdmin(target.greenlight.admin, redactor).catch(abort);
// The value stays in memory: the API client signs with it, NEG-2 looks for it in public pages.
const apiSecret = target.bbbApi.secret ? await resolveSecret(target.bbbApi.secret, redactor).catch(abort) : undefined;
const api = apiSecret ? new ScaleliteApi(target.bbbApi.url, apiSecret) : undefined;
if (!api) notes.push('no bbbApi.secret in the target: the checks against getMeetings are left out');

const media = tempFakeMedia(); // removed when the run ends, also on Ctrl-C
// Landing F16 (PE2f-F1): screenshots, console and Playwright trace of the browser contexts for every failed check.
const evidence = new Evidence(out, redactor, log);
let browser: Browser | undefined;
let session: Session | undefined;
/** The administrator's page after GL-1's sign-in, signed out in the finally below (landing F17, F16-verify N5). */
let signedIn: Page | undefined;
let stoppedEarly: string | undefined;
/** The client pages the bots saw, for NEG-2 (in memory only). */
const clientPages: { name: string; html: string }[] = [];
try {
  browser = await chromium.launch({
    channel: 'chromium',
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${media.audio}`,
      `--use-file-for-fake-video-capture=${media.video}`,
      '--autoplay-policy=no-user-gesture-required',
      // SCR-1: getDisplayMedia takes Chromium's fake screen without a picker
      '--auto-select-desktop-capture-source=Entire screen',
      '--enable-usermedia-screen-capturing',
      '--auto-accept-this-tab-capture',
    ],
  });
  // 1600x1000: below that the client's actions bar covers the whiteboard's pen (WB-1)
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await recordPeerConnections(ctx);
  const page = await ctx.newPage();
  const gl = await greenlightCheck(page, target.greenlight.url, admin).catch((e) => ({ check: errored('GL-1', 'administrator sign-in and room', 'smoke', e), friendlyId: undefined }));
  checks.push(gl.check);
  log(gl.check.id, gl.check.status);
  if (gl.friendlyId) {
    signedIn = page;
    // After GL-1's sign-in: the trace holds no password (evidence.ts).
    await evidence.watch(ctx, 'moderator');
    const friendlyId = gl.friendlyId;
    const meetingStartedAt = Date.now() - 60_000; // a minute of slack for the clocks of the hosts
    const tierSteps = full ? fullTier(browser, page, friendlyId, meetingStartedAt) : undefined;
    const run = await runMeeting({
      open: () => openMeeting(browser as Browser, target.greenlight.url, page, friendlyId, api, 15, false, (c) => evidence.watch(c, 'guest')),
      capture: (id) => evidence.capture(id),
      screenshot: async (s) => {
        await s.bots[1].page.screenshot({ path: join(out, 'guest.png') });
        if (full) clientPages.push(...(await Promise.all(s.bots.map(async (b) => ({ name: `client page of the ${b.name}`, html: await b.page.content() })))));
      },
      chat: (s) => chatCheck(s.bots, `${runId}m`),
      inMeeting: tierSteps?.inMeeting,
      close: (s) => closeMeeting(s, api),
      afterEnd: tierSteps?.afterEnd,
      abandon: async () => {
        const left = await api?.meetingByName(ROOM);
        if (left) await api?.end(left.meetingID);
      },
    });
    session = run.session;
    checks.push(...run.checks);
    if (run.stopped) notes.push(`the full tier stopped early: ${run.stopped}`);
    stoppedEarly = run.stopped;
    // TURN-1 opens a meeting of its own, with relay-only bots, after the main one has ended.
    if (full) checks.push(await attempt('TURN-1', 'forced relay: audio and video through TURN only', () => turnCheck(browser as Browser, target.greenlight.url, admin, friendlyId, api, evidence)));
  } else {
    for (const [id, title] of [['MEET-1', 'start as moderator, join as guest through the room link'], ['AUD-1', 'audio'], ['VID-1', 'camera'], ['CHAT-1', 'public chat'], ['END-1', 'end']]) checks.push(result(id, title, 'smoke', 'skip', 'GL-1 did not give a room'));
  }
} finally {
  // A new session token for the administrator, so that the cookie in a saved trace no longer signs in (evidence.ts),
  // also when a step between GL-1 and here threw. shortcut: a signal that kills the process skips it; the
  // administrator's next sign-in ends that session too.
  if (signedIn) await signOut(signedIn, target.greenlight.url).catch(() => undefined);
  await evidence.close();
  await browser?.close();
}
if (full) checks.push(...notReached(checks, stoppedEarly));
if (evidence.files.length > 0) notes.push(`evidence of the failed browser checks (landing F16), in this folder: ${evidence.files.join(', ')}`);
notes.push(...evidence.notes);

/** The full tier's checks as the two phases of runMeeting: in the meeting after the chat, and after its end. */
function fullTier(browser: Browser, moderator: Page, friendlyId: string, meetingStartedAt: number): { inMeeting: (s: Session) => Promise<CheckResult[]>; afterEnd: (s: Session, endedAt: number) => Promise<CheckResult[]> } {
  let gl: Page | undefined;
  let rec: RecordingRun | undefined;
  let processingBefore: number | undefined;
  return {
    async inMeeting(session) {
      const done: CheckResult[] = [];
      const viewers = session.bots.slice(1).map((b) => ({ name: b.name, page: b.page }));
      // Greenlight's API from a second page of the moderator's signed-in context; the first is in the client.
      gl = await moderator.context().newPage();
      await gl.goto(target.greenlight.url);
      const pages = session.bots.map((b) => b.page);
      /** Closes what a check left open (a menu, a panel, a dialog), so that it cannot block the next one. */
      const settle = async () => {
        for (const p of pages) for (let i = 0; i < 2; i++) await p.keyboard.press('Escape').catch(() => undefined);
      };
      const step = async (id: string, title: string, f: () => Promise<CheckResult>) => {
        await settle();
        return attempt(id, title, f);
      };
      if (features.recording) rec = await startRecording(moderator, ROOM, api).catch((e) => (done.push(errored('REC-1', 'recording start and stop', 'full', e)), undefined));
      done.push(await step('SCR-1', 'screen sharing', () => screenShareCheck(moderator, viewers)));
      await settle();
      const pres = await presentationCheck(moderator, viewers).catch((e) => ({ check: errored('PRES-1', 'upload, convert and show a presentation', 'full', e), uploadBytes: 0 }));
      done.push(pres.check);
      done.push(await step('WB-1', 'whiteboard', () => whiteboardCheck(session.bots)));
      done.push(pres.check.status === 'pass' ? await step('PRES-2', 'export with annotations', () => exportCheck(moderator, viewers[0].page, pres.uploadBytes)) : result('PRES-2', 'export with annotations', 'full', 'skip', 'PRES-1 did not pass'));
      await moderator.screenshot({ path: join(out, 'moderator-whiteboard.png') }).catch(() => undefined);
      // PRES-3 (landing S1-04): only where the target converts office files (features.officeConversion).
      done.push(features.officeConversion
        ? await step('PRES-3', 'upload an office file, convert and show it', async () => (await presentationCheck(moderator, viewers, 30_000, true)).check)
        : disabled('PRES-3', 'upload an office file, convert and show it'));
      done.push(await step('POLL-1', 'poll', () => pollCheck(moderator, viewers.map((v) => ({ page: v.page, displayName: GUEST_NAME })))));
      done.push(features.sharedNotes ? await step('NOTES-1', 'shared notes', () => notesCheck(moderator, viewers, `${runId} shared note`)) : disabled('NOTES-1', 'shared notes'));
      done.push(features.breakout ? await step('BRK-1', 'breakout rooms', () => breakoutCheck(moderator, viewers, api)) : disabled('BRK-1', 'breakout rooms'));
      await settle();
      if (rec) {
        await stopRecording(moderator, rec).catch(() => undefined);
        done.push(judgeRecordingStartStop(rec, !!api));
      } else if (!features.recording) done.push(disabled('REC-1', 'recording start and stop'));
      if (features.recording) processingBefore = await processingCount(gl, friendlyId).catch(() => undefined);
      return done;
    },
    async afterEnd(_session, endedAt) {
      if (!gl) throw new Error('no Greenlight page: the in-meeting phase did not run');
      const page = gl;
      const done: CheckResult[] = [];
      if (!features.recording) {
        for (const [id, title] of [['REC-2', 'processing and listing'], ['REC-3', 'appears in Greenlight'], ['REC-4', 'publish and protected playback']]) done.push(disabled(id, title));
        done.push(callbacksWithoutRecording());
        return done;
      }
      // Read right after the end, before REC-2's wait: the recording-ready callback lowers the counter again.
      const raisedMs = processingBefore === undefined ? undefined : await raisedAfter(page, friendlyId, processingBefore, endedAt).catch(() => undefined);
      log('waiting for the recording to be processed (up to 15 min)');
      let recordID: string | undefined;
      if (api && rec?.meetingID) {
        const p = await processingCheck(api, rec.meetingID, meetingStartedAt, endedAt).catch((e) => ({ check: errored('REC-2', 'processing and listing', 'full', e), recording: undefined }));
        done.push(p.check);
        recordID = p.recording?.recordID;
      } else done.push(processingWithoutMeeting(!!api));
      // With getRecordings done Greenlight gets 5 more minutes; without it, the whole processing time.
      const limit = recordID ? Date.now() - endedAt + 5 * 60_000 : 15 * 60_000;
      const g = await greenlightRecordingCheck(page, friendlyId, recordID, meetingStartedAt, endedAt, features.recordingDefault, limit).catch((e) => ({ check: errored('REC-3', 'appears in Greenlight', 'full', e), recording: undefined }));
      done.push(g.check);
      const found = g.recording;
      done.push(found ? await attempt('REC-4', 'publish and protected playback', () => playbackCheck(browser, page, friendlyId, found, features.recordingDefault, api, rec?.meetingID)) : result('REC-4', 'publish and protected playback', 'full', 'skip', 'REC-3 found no recording'));
      const afterReady = g.recording ? await processingCount(page, friendlyId).catch(() => undefined) : undefined;
      done.push(judgeCallbacks({ before: processingBefore, raisedMs, afterReady, recordingReady: g.check.status }));
      await page.close();
      return done;
    },
  };
}

const hosts = [host(target.greenlight.url), host(target.bbbApi.url), ...(session?.clientHosts ?? [])];
checks.push(await reach(target, session?.clientHosts ?? []).catch((e) => errored('REACH-1', 'reach', 'smoke', e)));
checks.push(await tlsCheck(hosts).catch((e) => errored('TLS-1', 'TLS', 'smoke', e)));
if (full) {
  checks.push(await headersCheck(target.greenlight.url).catch((e) => errored('HDR-1', 'security headers of Greenlight', 'full', e)));
  checks.push(await attempt('NEG-2', 'closed answers as closed', () => negativeCheck(target.greenlight.url, target.bbbApi.url, apiSecret, clientPages)));
  checks.push(await attempt('OBS-1', 'alarms and dashboard', () => observabilityCheck(target)));
  checks.push(await attempt('PLAT-ECS', 'ECS services and hosts', () => platformCheck(target)));
}

/** The opt-in checks get a browser of their own: the meeting's browser is closed by now. */
async function withBrowser<T>(f: (b: Browser) => Promise<T>): Promise<T> {
  const b = await chromium.launch({ channel: 'chromium', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${media.audio}`, `--use-file-for-fake-video-capture=${media.video}`] });
  try {
    return await f(b);
  } finally {
    await b.close();
  }
}
if (allow.has('mail')) {
  const aws = target.aws;
  checks.push(!features.mail ? disabled('MAIL-1', 'e-mail: a password-reset mail is delivered')
    : !aws ? result('MAIL-1', 'e-mail: a password-reset mail is delivered', 'full', 'skip', 'needs aws (the SES metrics)')
    : await attempt('MAIL-1', 'e-mail: a password-reset mail is delivered', () => withBrowser((b) => mailCheck({ browser: b, origin: target.greenlight.url, email: admin.email, region: aws.region, log }))));
}

if (inTier('load', tier)) {
  // The load run is its own program; it reads the same target and the generator stack's outputs.
  const loadOut = join(out, 'load');
  const code = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'load', 'orchestrate.ts'), '--target', a.target as string, '--out', loadOut, ...(a.steps ? ['--steps', a.steps] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => process.stdout.write(redactor.text(d)));
    child.stderr.on('data', (d) => process.stderr.write(redactor.text(d)));
    child.on('close', (c) => resolve(c ?? 1));
  });
  type Verdict = { check: string; pass: boolean; value: string } | string;
  let summary: { pass?: boolean; steps?: { step: number; bots: number; pass: boolean }[]; aborted?: string; scaleOut?: Verdict; scaleIn?: Verdict } = {};
  try {
    summary = JSON.parse(readFileSync(join(loadOut, 'summary.json'), 'utf8'));
  } catch {
    // no summary: the run stopped before its end (preflight, missing stack)
  }
  const m: Record<string, string> = Object.fromEntries((summary.steps ?? []).map((s) => [`${s.bots} bots`, s.pass ? 'PASS' : 'FAIL']));
  // SCALE-1 and SCALE-2 are judged by the load run; a string says why there was no verdict.
  for (const [id, v] of [['SCALE-1', summary.scaleOut], ['SCALE-2', summary.scaleIn]] as const) if (v !== undefined) m[id] = typeof v === 'string' ? `not tested: ${v}` : `${v.pass ? 'PASS' : 'FAIL'}: ${v.value}`;
  checks.push(result('LOAD-1', 'the ramp on Fargate (load/summary.json)', 'load', code === 0 ? 'pass' : 'fail', code === 0 ? undefined : (summary.aborted ?? `the load run ended with ${code}`), m));
}

// Last of all: after it the stage has one host less until the scaler replaces it.
if (allow.has('host-failure')) {
  const aws = target.aws;
  checks.push(!api ? skipFail1('needs bbbApi.secret (getMeetings tells whether a meeting runs)')
    : !aws || !target.hosts?.ec2Filter ? skipFail1('needs aws and hosts.ec2Filter')
    : await attempt('FAIL-1', 'host failure: new meetings start on another host', () => withBrowser(async (b) => failureCheck({ account: aws.account, deps: await liveDeps(b, target, admin, api), log, replaceWaitMs: (target.scaling?.startTimeoutMin ?? 20) * 60_000 }))));
}

const report = writeReport(out, { runId, target: target.name, tier, platform, startedAt, endedAt: new Date().toISOString(), hosts: [...new Set(hosts)], notes }, checks, redactor);
for (const c of report.checks) log(`${c.status.toUpperCase().padEnd(5)} ${c.id} ${c.title}${c.reason ? `: ${c.reason}` : ''}`);
log(`RESULT ${report.pass ? 'PASS' : 'FAIL'}: ${report.counts.pass} passed, ${report.counts.fail} failed, ${report.counts.error} errors, ${report.counts.skip} skipped; ${join(out, 'report.html')}`);
process.exit(report.pass ? 0 : 1);
