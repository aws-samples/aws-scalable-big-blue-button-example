// The two network profiles of the generator stack, judged on what their Fargate tasks report (src/load/probe.ts and
// the LTSAMPLE lines of src/load/task.ts). Pure.
// TURN-2: a task whose group allows only TCP 443 out (no UDP) joins a meeting of 2 bots; audio and video must flow,
//   and every selected candidate pair must be relay: media went through TURN over TLS on 443.
// NEG-1: a task that the target never admits (its address is never put into the prefix list) opens a TCP connection
//   to Greenlight and the API on 443 and to every network.mustBeClosed entry; none may open. A control call to a
//   public AWS endpoint must answer first, and an entry whose port the outsider group does not let out fails as
//   unproven: without either, silence would come from the task itself.
import { type CheckResult, result } from '../core/check.ts';

export interface ProbeResult {
  name: string;
  /** answered: any HTTP status or an open TCP connection; closed: refused or timed out; unknown: anything else. */
  outcome: 'answered' | 'closed' | 'unknown';
  detail: string;
}

/** Pure: what an error of a TCP connect says about the target. Only a refused connection is closed (the timeout before
 * a connection opened is handled by the probe itself). A reset or a broken socket came after the connection opened:
 * the port answered. Anything else (a name that does not resolve, no route from the task) proves nothing. */
export function classifyError(e: unknown): ProbeResult['outcome'] {
  const err = e as { code?: string; cause?: { code?: string } };
  const code = err?.cause?.code ?? err?.code ?? '';
  if (code === 'ECONNREFUSED') return 'closed';
  if (['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(code)) return 'answered';
  return 'unknown';
}

export function judgeNeg1(control: { status?: number; detail: string }, probes: ProbeResult[]): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = { 'control (public AWS endpoint)': control.status ?? control.detail };
  if (control.status !== 200) problems.push(`the outsider task reached no public endpoint (${control.detail}): nothing is proven`);
  for (const p of probes) {
    m[p.name] = `${p.outcome}: ${p.detail}`;
    if (p.outcome === 'answered') problems.push(`${p.name} answered an outsider (${p.detail})`);
    if (p.outcome === 'unknown') problems.push(`${p.name}: no proof of closed (${p.detail})`);
  }
  if (!probes.length) problems.push('nothing was probed');
  return result('NEG-1', 'closed from outside: no answer to a task the target does not admit', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export function judgeTurn2(ready: boolean, media: { pass: boolean; detail: string }, bots: { name: string; pairs: string[] }[]): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = { 'stage reached on TCP 443': ready, 'audio and video': media.detail };
  if (!ready) problems.push('the TCP-only task did not reach the stage on 443');
  if (!media.pass) problems.push(`audio and video without UDP: ${media.detail}`);
  for (const b of bots) {
    m[`${b.name} selected pairs`] = b.pairs.join(', ') || 'none';
    if (!b.pairs.length) problems.push(`${b.name} has no selected candidate pair`);
    else if (b.pairs.some((p) => p !== 'relay')) problems.push(`${b.name} uses a pair that is not relay (${b.pairs.join(', ')})`);
  }
  if (!bots.length) problems.push('no bot reported its candidate pairs');
  return result('TURN-2', 'UDP blocked: audio and video through TURN over TLS on 443', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

/** One egress rule of a security group as DescribeSecurityGroupRules gives it. */
export interface EgressRule {
  IsEgress?: boolean;
  IpProtocol?: string;
  FromPort?: number;
  ToPort?: number;
  CidrIpv4?: string;
}

/** Pure: the ports of `wanted` that an IPv4 egress rule (TCP, or all protocols) of the group lets out. */
export function tcpEgressPorts(rules: EgressRule[], wanted: number[]): number[] {
  const open = rules.filter((r) => r.IsEgress && r.CidrIpv4 && (r.IpProtocol === 'tcp' || r.IpProtocol === '-1'));
  return [...new Set(wanted)].filter((p) => open.some((r) => r.IpProtocol === '-1' || ((r.FromPort ?? -1) <= p && p <= (r.ToPort ?? -1))));
}

/** Pure: the probe's TCP entries: Greenlight and the API on 443, then every network.mustBeClosed entry. */
export function neg1Entries(greenlight: string, bbbApi: string, mustBeClosed: { host: string; port: number }[]): { name: string; host: string; port: number }[] {
  return [
    { name: 'Greenlight', host: new URL(greenlight).hostname, port: 443 },
    { name: 'BigBlueButton API', host: new URL(bbbApi).hostname, port: 443 },
    ...mustBeClosed.map((x) => ({ name: `${x.host}:${x.port}`, host: x.host, port: x.port })),
  ];
}
