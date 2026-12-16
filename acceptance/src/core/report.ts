// The report of a run: report.json (the data), report.md and report.html (the same as a table, pass or fail per
// function). Everything goes through the redactor; the HTML file is self-contained (no script, no external file).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult, Status, Tier } from './check.ts';
import type { Redactor } from './redact.ts';

export interface RunInfo {
  runId: string;
  target: string;
  tier: Tier;
  platform: string;
  startedAt: string;
  endedAt: string;
  /** Hosts the suite talked to (Greenlight, API, BigBlueButton hosts), without paths. */
  hosts: string[];
  /** Target version 1 converted to 2, an unknown platform check skipped, and the like. */
  notes: string[];
}

export interface Report extends RunInfo {
  pass: boolean;
  counts: Record<Status, number>;
  checks: CheckResult[];
}

export function buildReport(info: RunInfo, checks: CheckResult[]): Report {
  const counts: Record<Status, number> = { pass: 0, fail: 0, skip: 0, error: 0 };
  for (const c of checks) counts[c.status]++;
  return { ...info, pass: counts.fail === 0 && counts.error === 0, counts, checks };
}

const MARK: Record<Status, string> = { pass: 'PASS', fail: 'FAIL', skip: 'skip', error: 'ERROR' };
const measured = (c: CheckResult) => Object.entries(c.measurements ?? {}).map(([k, v]) => `${k} ${v}`).join('; ');
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function toMarkdown(r: Report): string {
  const lines = [
    `# Acceptance run ${r.runId}: ${r.pass ? 'PASS' : 'FAIL'}`,
    '',
    `Target \`${r.target}\` (${r.platform}), tier ${r.tier}, ${r.startedAt} to ${r.endedAt}.`,
    `${r.counts.pass} passed, ${r.counts.fail} failed, ${r.counts.error} errors, ${r.counts.skip} skipped.`,
    '',
    '| Id | Function | Result | Reason | Measured |',
    '| --- | --- | --- | --- | --- |',
    ...r.checks.map((c) => `| ${c.id} | ${cell(c.title)} | ${MARK[c.status]} | ${cell(c.reason ?? '')} | ${cell(measured(c))} |`),
  ];
  if (r.notes.length) lines.push('', 'Notes:', '', ...r.notes.map((n) => `- ${n}`));
  return lines.join('\n') + '\n';
}

export function toHtml(r: Report): string {
  const rows = r.checks
    .map((c) => `<tr class="${c.status}"><td>${html(c.id)}</td><td>${html(c.title)}</td><td>${MARK[c.status]}</td><td>${html(c.reason ?? '')}</td><td>${html(measured(c))}</td></tr>`)
    .join('\n');
  const notes = r.notes.length ? `<ul>${r.notes.map((n) => `<li>${html(n)}</li>`).join('')}</ul>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Acceptance run ${html(r.runId)}</title>
<style>body{font-family:sans-serif;margin:2em}table{border-collapse:collapse}td,th{border:1px solid #999;padding:4px 8px;text-align:left;vertical-align:top}
tr.pass td:nth-child(3){color:#0a0}tr.fail td:nth-child(3),tr.error td:nth-child(3){color:#c00;font-weight:bold}tr.skip td:nth-child(3){color:#777}</style></head>
<body><h1>Acceptance run ${html(r.runId)}: ${r.pass ? 'PASS' : 'FAIL'}</h1>
<p>Target <code>${html(r.target)}</code> (${html(r.platform)}), tier ${html(r.tier)}, ${html(r.startedAt)} to ${html(r.endedAt)}.
${r.counts.pass} passed, ${r.counts.fail} failed, ${r.counts.error} errors, ${r.counts.skip} skipped.</p>
<table><tr><th>Id</th><th>Function</th><th>Result</th><th>Reason</th><th>Measured</th></tr>
${rows}
</table>${notes}</body></html>
`;
}

/** Writes the three files into dir, each redacted; returns the report as written. */
export function writeReport(dir: string, info: RunInfo, checks: CheckResult[], redactor: Redactor): Report {
  const report = redactor.json(buildReport(info, checks));
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(dir, 'report.md'), redactor.text(toMarkdown(report)));
  writeFileSync(join(dir, 'report.html'), redactor.text(toHtml(report)));
  return report;
}
