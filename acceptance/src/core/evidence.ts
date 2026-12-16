// What a failed check leaves in --out (landing F16, stage proof PE2f, finding F1: MEET-1 failed from 21:11Z in every
// run, and the report held one line, "locator.click: Timeout 60000ms exceeded"). For every browser context the suite
// watches (the moderator's after its Greenlight sign-in, each guest's), a failed check writes:
// - <check>-<context>-page<n>.png: a screenshot of each open page;
// - <check>-<context>-console.log: the pages' URLs, the slot their BigBlueButton host names (g1-2 of
//   g1-2.bbb.<domain>), the main-frame navigations, the console, page errors, failed requests and HTTP answers of 400
//   and above, every line through the run's Redactor (no URL query, no address, no known secret);
// - <check>-<context>-trace.zip: the Playwright trace (actions, screenshots, DOM snapshots, network) since the
//   context's previous capture. It is not redacted: it holds the bots' join URLs with their checksum and session token,
//   which are good only while that meeting runs (the suite ends every meeting it starts), and the moderator's Greenlight
//   session cookie, which the suite's sign-out at the end of the run makes worthless (Greenlight gives the user a new
//   session token at sign-out; its sign-in does the same, so no other session of the administrator outlives a run
//   anyway). Tracing starts after the sign-in, so the password is not in it.
// Landing F17 (stage proof PE2g, finding F2): a capture that cannot write a file (every watched context already closed,
// a screenshot, the console log or the trace that fails) says so and why, in `notes` (report.json) and in the log line.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import type { Redactor } from './redact.ts';

/** The slot a BigBlueButton host name names: g1-2 of g1-2.bbb.example.org (cdk/lib/bbb-slot-generation.ts). */
export function slotOfHost(host: string): string | undefined {
  return /^(g[1-9][0-9]*-[1-9][0-9]*)\.bbb\./.exec(host)?.[1];
}

/** The slots the URLs reach, in order of first appearance. */
export function slotsOf(urls: readonly string[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    let host = '';
    try {
      host = new URL(u).host;
    } catch {
      continue;
    }
    const s = slotOfHost(host);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** The most lines kept per context (the newest): a long full tier must not fill the memory. */
export const MAX_LINES = 5000;

interface Watched {
  readonly name: string;
  readonly ctx: BrowserContext;
  readonly lines: string[];
  readonly navigations: string[];
  closed: boolean;
}

export class Evidence {
  private readonly watched: Watched[] = [];
  /** Every file written, relative to --out. */
  readonly files: string[] = [];
  /** What a capture could not write, and why (redacted); the run puts them into report.json's notes. */
  readonly notes: string[] = [];

  private readonly out: string;
  private readonly redactor: Redactor;
  private readonly log: (line: string) => void;
  private readonly now: () => Date;

  constructor(out: string, redactor: Redactor, log: (line: string) => void = () => {}, now: () => Date = () => new Date()) {
    this.out = out;
    this.redactor = redactor;
    this.log = log;
    this.now = now;
  }

  /** Starts the trace of `ctx` and keeps what its pages report. Call it after any sign-in in that context. */
  async watch(ctx: BrowserContext, name: string): Promise<void> {
    const w: Watched = { name, ctx, lines: [], navigations: [], closed: false };
    this.watched.push(w);
    const add = (list: string[], line: string) => {
      list.push(`${this.now().toISOString()} ${line}`);
      if (list.length > MAX_LINES) list.splice(0, list.length - MAX_LINES);
    };
    const follow = (p: Page) => {
      p.on('console', (m) => add(w.lines, `console.${m.type()} ${m.text()}`));
      p.on('pageerror', (e) => add(w.lines, `pageerror ${e.message}`));
      p.on('requestfailed', (r) => add(w.lines, `requestfailed ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ''}`));
      p.on('response', (r) => {
        if (r.status() >= 400) add(w.lines, `http ${r.status()} ${r.request().method()} ${r.url()}`);
      });
      p.on('framenavigated', (f) => {
        if (f === p.mainFrame()) add(w.navigations, f.url());
      });
    };
    ctx.pages().forEach(follow);
    ctx.on('page', follow);
    ctx.on('close', () => {
      w.closed = true;
    });
    await ctx.tracing.start({ screenshots: true, snapshots: true });
    await ctx.tracing.startChunk();
  }

  /** Writes the evidence of every open context for the failed check `id`; a step that fails is left out and noted,
   * never thrown. */
  async capture(id: string, facts: Readonly<Record<string, string | number | boolean>> = {}): Promise<string[]> {
    const written: string[] = [];
    const note = (line: string) => {
      const text = this.redactor.text(line);
      this.notes.push(text);
      this.log(text);
    };
    const why = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200);
    const open = this.watched.filter((x) => !x.closed);
    if (open.length === 0) {
      const closed = this.watched.map((x) => x.name);
      note(`${id} evidence not captured: ${closed.length ? `every watched browser context was already closed (${closed.join(', ')})` : 'no browser context was watched'}`);
    }
    for (const w of open) {
      const base = `${id}-${w.name}`;
      const pages = w.ctx.pages();
      for (const [i, p] of pages.entries()) {
        const file = `${base}-page${i + 1}.png`;
        await p.screenshot({ path: join(this.out, file) }).then(() => written.push(file), (e) => note(`${id} evidence ${w.name}: ${file} not captured: ${why(e)}`));
      }
      const urls = pages.map((p) => p.url());
      const slots = slotsOf([...urls, ...w.navigations.map((l) => l.slice(l.indexOf(' ') + 1))]);
      const text = [
        `${id}, context ${w.name}, written ${this.now().toISOString()}`,
        ...Object.entries(facts).map(([k, v]) => `${k}: ${v}`),
        `slots: ${slots.join(', ') || 'none'}`,
        ...urls.map((u, i) => `page${i + 1}: ${u}`),
        'navigations:', ...w.navigations,
        'console, page errors, failed requests, HTTP 400 and above:', ...w.lines,
      ].map((l) => this.redactor.text(l)).join('\n');
      const log = `${base}-console.log`;
      try {
        writeFileSync(join(this.out, log), `${text}\n`);
        written.push(log);
      } catch (e) {
        note(`${id} evidence ${w.name}: ${log} not written: ${why(e)}`);
      }
      const trace = `${base}-trace.zip`;
      await w.ctx.tracing.stopChunk({ path: join(this.out, trace) }).then(() => written.push(trace), (e) => note(`${id} evidence ${w.name}: ${trace} not captured: ${why(e)}`));
      await w.ctx.tracing.startChunk().catch(() => undefined);
      this.log(this.redactor.text(`${id} evidence ${w.name}: slot ${slots.join(', ') || 'none'}; ${urls.map((u, i) => `page${i + 1} ${u}`).join('; ')}`));
    }
    this.files.push(...written);
    return written;
  }

  /** Ends the trace of every open context without writing it. */
  async close(): Promise<void> {
    for (const w of this.watched.filter((x) => !x.closed)) await w.ctx.tracing.stop().catch(() => undefined);
  }
}
