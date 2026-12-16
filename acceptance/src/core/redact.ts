// One redaction for everything the suite writes (report, log lines, file names): known secret values, also in their
// URL-encoded, Base64 and JSON-escaped forms; the query of every URL (join URLs carry a checksum and a session token);
// IPv4 addresses, also dashed as in EC2 host names (ec2-3-120-11-22..., ip-10-0-1-5...); and IPv6 addresses.

const URL_QUERY = /((?:https?|wss?):\/\/[^\s?"'<>]*)\?[^\s"'<>]*/g;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const IPV4 = new RegExp(`(?<![\\d.])${OCTET}(?:\\.${OCTET}){3}(?![\\d.])`, 'g');
// "ec2-" and "ip-" end in a digit or a dash, so their dashed address is found by its prefix.
const IPV4_DASHED = new RegExp(`(?:(?<=\\b(?:ec2|ip)-)|(?<![\\d-]))${OCTET}(?:-${OCTET}){3}(?![\\d-])`, 'g');
// Eight groups, or a "::" form (with an optional IPv4 tail). A time like 04:29:35 has neither, so it stays.
const H = '[0-9a-f]{1,4}';
const IPV6 = new RegExp(`(?<![0-9a-z:.])(?:(?:${H}:){7}${H}|(?:${H}:){0,6}(?:${H})?::(?:${H}:){0,6}(?:${OCTET}(?:\\.${OCTET}){3}|${H})?)(?![0-9a-z:]|\\.\\d)`, 'gi');
// Landing F17 (F16-verify N5): a token outside a URL, in a client's console line: as a JSON field ("sessionToken":"…",
// also JSON-escaped) or as key=value / key: value. The value goes up to a quote, a backslash, a space or a separator.
const TOKEN_FIELD = /\b(sessionToken|authToken|checksum)(\\?"?\s*[:=]\s*\\?"?)[^\s"'\\&,;}<>]+/gi;

export class Redactor {
  private readonly values: string[] = [];

  /** Remembers a secret value and its encoded forms; values shorter than 6 characters are not secrets the suite handles.
   * shortcut: an encoding of a longer string that contains the secret is not found; only the value's own encodings are. */
  add(value: string | undefined): void {
    if (!value || value.length < 6) return;
    const b64 = Buffer.from(value, 'utf8').toString('base64');
    const forms = [value, encodeURIComponent(value), encodeURIComponent(value).replace(/%20/g, '+'), b64, b64.replace(/=+$/, ''), Buffer.from(value, 'utf8').toString('base64url'), JSON.stringify(value).slice(1, -1)];
    for (const f of forms) if (!this.values.includes(f)) this.values.push(f);
    this.values.sort((a, b) => b.length - a.length); // the longer first, so that a prefix cannot leave a tail
  }

  text(input: unknown): string {
    let s = String(input);
    for (const v of this.values) s = s.split(v).join('<secret>');
    return s.replace(URL_QUERY, '$1?(cut)').replace(TOKEN_FIELD, '$1$2(cut)').replace(IPV6, '<ipv6>').replace(IPV4, '<ipv4>').replace(IPV4_DASHED, '<ipv4>');
  }

  /** A deep copy of a JSON value with every string redacted, object keys included (measurements use host names as
   * keys). shortcut: two keys that redact to the same text keep the last value; name hosts by name, not by address. */
  json<T>(value: T): T {
    return JSON.parse(JSON.stringify(value), (_k, v) => {
      if (typeof v === 'string') return this.text(v);
      if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [this.text(k), x]));
      return v;
    }) as T;
  }
}
