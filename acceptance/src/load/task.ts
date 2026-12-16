// One generator task on Fargate: runs the bots of LT_TASK (JSON from the orchestrator) in one Chromium, each at its
// joinAt, samples getStats of every bot once per LT_TASK.sampleS, and writes one JSON line per event to stdout, which
// the task's log group keeps:
//   LTREADY  the stage answered (the prefix list holds this task's address)
//   LTJOIN   one bot joined, or failed (times in ms, error text cut at '?')
//   LTSAMPLE every sampleS: the window facts of each bot, and this task's CPU
//   LTEND    the end: the moderators ended their meetings
// Greenlight's administrator comes from GL_EMAIL and GL_PASSWORD (ECS secrets) and is removed from the environment
// before Chromium starts. The process ends itself at endAt + 5 minutes whatever happens.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { cut, endMeeting, joinAudio, muteMicrophone, readStats, recordPeerConnections, shareCamera, waitForClient } from '../core/client.ts';
import { sampleTree } from '../core/cpu.ts';
import type { Stat } from '../core/evaluate.ts';
import { joinAsGuest, signIn, startMeeting } from '../core/greenlight.ts';
import { writeFakeMedia } from '../core/media.ts';
import { type PlannedBot, sampleRow } from './plan.ts';

interface TaskInput {
  run: string;
  task: number;
  origin: string;
  endAt: number;
  sampleS: number;
  bots: PlannedBot[];
}

// NEG-1 starts this image with LT_PROBE instead of LT_TASK (ECS overrides cannot change the entry point).
if (process.env.LT_PROBE) {
  delete process.env.GL_EMAIL;
  delete process.env.GL_PASSWORD;
  await import('./probe.ts');
  process.exit(0);
}
const input = JSON.parse(process.env.LT_TASK ?? '{}') as TaskInput;
const email = process.env.GL_EMAIL ?? '';
const password = process.env.GL_PASSWORD ?? '';
delete process.env.GL_EMAIL;
delete process.env.GL_PASSWORD;
const vcpu = Number(process.env.TASK_VCPU ?? 1);
const emit = (kind: string, body: object) => console.log(`${kind} ${JSON.stringify({ run: input.run, task: input.task, t: Date.now(), ...body })}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const error = (e: unknown) => cut((e as Error)?.message ?? e).split('\n')[0].slice(0, 300);

if (!input.run || !Array.isArray(input.bots) || !email || !password) {
  console.error('LT_TASK, GL_EMAIL and GL_PASSWORD are required');
  process.exit(2);
}
setTimeout(() => process.exit(3), input.endAt + 300_000 - Date.now()).unref();

// The stage answers only after the orchestrator put this task's address into the prefix list.
const firstJoin = Math.min(...input.bots.map((b) => b.joinAt));
let reachable = false;
for (;;) {
  reachable = await fetch(`${input.origin}/`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status === 200, () => false);
  if (reachable || Date.now() > firstJoin + 120_000) break;
  await sleep(5000);
}
emit('LTREADY', { ok: reachable });

const media = writeFakeMedia(mkdtempSync(join(tmpdir(), 'bbb-loadtest-')));
const browser = await chromium.launch({
  channel: 'chromium',
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${media.audio}`,
    `--use-file-for-fake-video-capture=${media.video}`,
    '--autoplay-policy=no-user-gesture-required',
    // A presenting bot (lecture profile) shares Chromium's fake screen without a dialog, as SCR-1 does.
    '--auto-select-desktop-capture-source=Entire screen',
    '--enable-usermedia-screen-capturing',
    // Fargate gives /dev/shm 64 MiB; Chromium keeps its shared memory in /tmp instead.
    '--disable-dev-shm-usage',
  ],
});

interface Live {
  bot: PlannedBot;
  page: Page;
  prev: Stat[];
}
const live: Live[] = [];
const timeout = 120_000;

async function runBot(bot: PlannedBot): Promise<void> {
  await sleep(bot.joinAt - Date.now());
  const started = Date.now();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await recordPeerConnections(ctx);
  const page = await ctx.newPage();
  const record: Record<string, unknown> = { name: bot.name, room: bot.room, role: bot.role, joinAt: bot.joinAt, lateMs: started - bot.joinAt };
  try {
    if (!bot.friendlyId) throw new Error(`no Greenlight room id for ${bot.room}`);
    if (bot.role === 'moderator') {
      const status = await signIn(page, input.origin, email, password);
      if (status !== 200) throw new Error(`Greenlight sign-in: HTTP ${status}`);
      await startMeeting(page, input.origin, bot.friendlyId, timeout);
    } else {
      // The moderator may still be starting: a guest that finds no running meeting tries again.
      for (let attempt = 1; ; attempt++) {
        try {
          await joinAsGuest(page, input.origin, bot.friendlyId, bot.name, timeout);
          break;
        } catch (e) {
          if (attempt >= 3) throw e;
          await sleep(15_000);
        }
      }
    }
    await waitForClient(page, timeout);
    record.joinMs = Date.now() - started;
    record.joinedAt = Date.now();
    record.host = new URL(page.url()).host;
    record.audioMs = await joinAudio(page, timeout);
    // A listener of a load profile joins with the microphone and mutes it, as a participant does.
    if (bot.mic === false) {
      record.muteClicks = await muteMicrophone(page);
    }
    if (bot.camera !== false) record.videoMs = await shareCamera(page, timeout);
    if (bot.screen) {
      const t1 = Date.now();
      await page.locator('[data-test=startScreenShare]').click({ timeout });
      await page.locator('[data-test=stopScreenShare]').waitFor({ state: 'visible', timeout });
      record.screenMs = Date.now() - t1;
    }
    live.push({ bot, page, prev: await readStats(page).catch(() => []) });
  } catch (e) {
    record.error = error(e);
  }
  emit('LTJOIN', record);
}

const bots = Promise.all(input.bots.map(runBot));
let cpu = sampleTree();
while (Date.now() < input.endAt) {
  await sleep(Math.min(input.sampleS * 1000, input.endAt - Date.now()));
  const now = sampleTree();
  const cpuPct = Math.round((100 * (now.cpuSeconds - cpu.cpuSeconds)) / ((now.at - cpu.at) / 1000) / vcpu);
  cpu = now;
  const rows = await Promise.all(
    live.map(async (l) => {
      const s = await readStats(l.page).catch(() => [] as Stat[]);
      const row = sampleRow(l.bot.name, l.bot.room, l.prev, s);
      l.prev = s;
      return row;
    }),
  );
  emit('LTSAMPLE', { cpuPct, rssMiB: now.rssMiB, bots: rows });
}
await Promise.race([bots, sleep(1000)]);
const ended: string[] = [];
for (const l of live.filter((x) => x.bot.role === 'moderator')) {
  await endMeeting(l.page, 30_000).then(() => ended.push(l.bot.room), () => undefined);
}
emit('LTEND', { ended });
await browser.close();
process.exit(0);
