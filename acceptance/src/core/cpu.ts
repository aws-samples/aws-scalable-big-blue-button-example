// CPU time and memory of this process and every process under it (the bot browsers), read from /proc.
// shortcut: Linux only and assumes 100 clock ticks per second (the kernel default); read `getconf CLK_TCK` if a
// host differs.
import { readdirSync, readFileSync } from 'node:fs';

export interface ProcStat {
  pid: number;
  ppid: number;
  ticks: number; // utime + stime
  rssPages: number;
}

/** Parses /proc/<pid>/stat. The command name may hold spaces and parentheses, so fields count from the last ')'. */
export function parseStat(line: string): ProcStat {
  const pid = Number(line.slice(0, line.indexOf(' ')));
  const f = line.slice(line.lastIndexOf(')') + 2).split(' ');
  // f[0] is field 3 (state): ppid is field 4, utime 14, stime 15, rss 24.
  return { pid, ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), rssPages: Number(f[21]) };
}

/** Sums the processes of the tree under root (root included). */
export function treeTotals(all: ProcStat[], root: number): { processes: number; ticks: number; rssPages: number } {
  const children = new Map<number, ProcStat[]>();
  for (const p of all) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const self = all.find((p) => p.pid === root);
  const todo = self ? [self] : [];
  let processes = 0;
  let ticks = 0;
  let rssPages = 0;
  while (todo.length) {
    const p = todo.pop() as ProcStat;
    processes++;
    ticks += p.ticks;
    rssPages += p.rssPages;
    todo.push(...(children.get(p.pid) ?? []));
  }
  return { processes, ticks, rssPages };
}

export function sampleTree(root = process.pid): { at: number; processes: number; cpuSeconds: number; rssMiB: number } {
  const all: ProcStat[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      all.push(parseStat(readFileSync(`/proc/${d}/stat`, 'utf8')));
    } catch {
      // the process ended between readdir and read
    }
  }
  const t = treeTotals(all, root);
  return { at: Date.now(), processes: t.processes, cpuSeconds: t.ticks / 100, rssMiB: Math.round((t.rssPages * 4096) / 2 ** 20) };
}
