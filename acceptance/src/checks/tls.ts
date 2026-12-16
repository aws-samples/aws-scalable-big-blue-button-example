// TLS-1: per host, the certificate chain verifies against the system roots, the name matches, it is valid for more
// than 14 days, the protocol is TLS 1.2 or 1.3, and plain HTTP on port 80 redirects to HTTPS.
import { checkServerIdentity, connect } from 'node:tls';
import { type CheckResult, result } from '../core/check.ts';
import type { Fetch } from './reach.ts';

export interface TlsFacts {
  authorized: boolean;
  authorizationError?: string;
  nameOk: boolean;
  validTo?: string;
  protocol?: string;
}
export type TlsProbe = (host: string) => Promise<TlsFacts>;

export const tlsProbe: TlsProbe = (host) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host, port: 443, servername: host, rejectUnauthorized: false, timeout: 15_000 }, () => {
      const cert = socket.getPeerCertificate();
      const facts: TlsFacts = {
        authorized: socket.authorized,
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : undefined,
        nameOk: !!cert && checkServerIdentity(host, cert) === undefined,
        validTo: cert?.valid_to,
        protocol: socket.getProtocol() ?? undefined,
      };
      socket.end();
      resolve(facts);
    });
    socket.on('timeout', () => socket.destroy(new Error('TLS timeout')));
    socket.on('error', reject);
  });

const MIN_DAYS = 14;

export async function tlsCheck(hosts: string[], probe: TlsProbe = tlsProbe, fetchFn: Fetch = fetch, now = Date.now()): Promise<CheckResult> {
  const m: Record<string, string | number | boolean> = {};
  const problems: string[] = [];
  for (const host of [...new Set(hosts)]) {
    try {
      const f = await probe(host);
      const days = f.validTo ? Math.floor((Date.parse(f.validTo) - now) / 86_400_000) : -1;
      m[`${host} days valid`] = days;
      m[`${host} protocol`] = f.protocol ?? 'none';
      if (!f.authorized) problems.push(`${host}: chain does not verify (${f.authorizationError ?? 'unknown'})`);
      if (!f.nameOk) problems.push(`${host}: certificate does not name the host`);
      if (days <= MIN_DAYS) problems.push(`${host}: certificate valid ${days} more days (want more than ${MIN_DAYS})`);
      if (f.protocol !== 'TLSv1.2' && f.protocol !== 'TLSv1.3') problems.push(`${host}: protocol ${f.protocol}`);
    } catch (e) {
      problems.push(`${host}: ${(e as Error).message}`);
    }
    try {
      const r = await fetchFn(`http://${host}/`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      const to = r.headers.get('location') ?? '';
      m[`${host} port 80`] = `${r.status}${to.startsWith('https://') ? ' to https' : ''}`;
      if (![301, 302, 307, 308].includes(r.status) || !to.startsWith('https://')) problems.push(`${host}: port 80 answers ${r.status} without a redirect to HTTPS`);
    } catch (e) {
      // A closed port 80 is no downgrade either; it is reported, not failed.
      m[`${host} port 80`] = `closed (${(e as Error).message.split('\n')[0]})`;
    }
  }
  return result('TLS-1', 'certificate chain, name, lifetime and protocol; HTTP redirects to HTTPS', 'smoke', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}
