// NEG-1's Fargate task: started by the orchestrator with the generator stack's outsider group, whose address the
// target never admits. It reads LT_PROBE (JSON: run, control URL, TCP entries, the TCP ports the outsider group lets
// out), and writes one line to stdout for the log group:
//   LTPROBE { run, control: { status | detail }, probes: [{ name, outcome, detail }], secretsInEnv: [names] }
// Every entry is one TCP connect (Greenlight and the API on 443): an opened connection is an answer, whatever comes
// after it. An entry whose port the group does not let out is not tried: its silence would come from the task itself.
// It needs no secret and calls no AWS API.
import { connect } from 'node:net';
import { classifyError, type ProbeResult } from '../checks/profiles.ts';
import { cut } from '../core/client.ts';

interface ProbeInput {
  run: string;
  control: string;
  tcp: { name: string; host: string; port: number }[];
  /** TCP ports the outsider group allows out (read from its egress rules by the orchestrator). */
  reachablePorts: number[];
}
const input = JSON.parse(process.env.LT_PROBE ?? '{}') as ProbeInput;
if (!input.run || !input.control || !Array.isArray(input.tcp) || !Array.isArray(input.reachablePorts)) {
  console.error('LT_PROBE is required');
  process.exit(2);
}
const LIMIT_MS = 10_000;
const why = (e: unknown) => cut(String((e as Error)?.cause ?? (e as Error)?.message ?? e)).split('\n')[0].slice(0, 120);

const control = await fetch(input.control, { signal: AbortSignal.timeout(LIMIT_MS) }).then(
  async (r) => (await r.body?.cancel(), { status: r.status, detail: `HTTP ${r.status}` }),
  (e) => ({ detail: why(e) }),
);
const probes: ProbeResult[] = [];
for (const t of input.tcp) {
  if (!input.reachablePorts.includes(t.port)) {
    probes.push({ name: t.name, outcome: 'unknown', detail: `the outsider group lets no TCP ${t.port} out` });
    continue;
  }
  probes.push(
    await new Promise<ProbeResult>((resolve) => {
      const s = connect({ host: t.host, port: t.port, timeout: LIMIT_MS });
      // The socket's timeout fires only while no connection opened: after 'connect' the promise is settled.
      s.once('connect', () => (s.destroy(), resolve({ name: t.name, outcome: 'answered', detail: 'TCP connected' })));
      s.once('timeout', () => (s.destroy(), resolve({ name: t.name, outcome: 'closed', detail: 'TCP connect timed out' })));
      s.once('error', (e) => resolve({ name: t.name, outcome: classifyError(e), detail: why(e) }));
    }),
  );
}
// The task definition hands every task the administrator; task.ts drops it before this runs. Names only, never values.
const secretsInEnv = ['GL_EMAIL', 'GL_PASSWORD'].filter((k) => process.env[k] !== undefined);
console.log(`LTPROBE ${JSON.stringify({ run: input.run, t: Date.now(), control, probes, secretsInEnv })}`);
