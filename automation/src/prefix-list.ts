/**
 * The stage's own host addresses (landing S1-05b): the customer-managed prefix list bbb-<stage>-own-hosts holds the
 * public IPv4 of every running BigBlueButton host and TURN host of the stage, one /32 each. The TURN rules of the
 * Network stack use it (relay to and from the hosts, the TURN hosts' only UDP way out); nothing else writes it. The
 * template creates it without entries; the scaler compares it with this target in every run and changes only the
 * difference (act.ts syncOwnHosts). Pure: no AWS client, no I/O.
 */

/** The fields of an EC2 instance the target is made of (DescribeInstances). */
export interface OwnHostInstance {
  readonly InstanceId?: string;
  readonly PublicIpAddress?: string;
  readonly State?: { readonly Name?: string };
  readonly Tags?: readonly { readonly Key?: string; readonly Value?: string }[];
}

export interface OwnHostEntry {
  /** Always <address>/32. */
  readonly cidr: string;
  /** What the entry is, for a person reading the list: "g1-2 i-0abc..." or "turn i-0abc...". */
  readonly description: string;
}

export interface OwnHostsPlan {
  readonly add: readonly OwnHostEntry[];
  readonly remove: readonly string[];
  /** Target entries that do not fit into the list's MaxEntries; they stay out until an entry leaves. */
  readonly missing: readonly OwnHostEntry[];
}

/** EC2 states in which an instance holds its public IPv4 and can send or receive media. */
export const OWN_HOST_STATES: readonly string[] = ['pending', 'running'];
/** The tags that make an instance of the stage one of its own hosts: a slot host, or a TURN host. */
export const SLOT_TAG = 'bbb:slot';
export const ROLE_TAG = 'bbb:role';
export const TURN_ROLE = 'turn';
// ModifyManagedPrefixList takes at most 100 entries to add and 100 to remove in one call; the list holds at most 59
// (config/schema.json turn.ownHostsMaxEntries, which may be raised to 100 with the rule quota), so one call always
// reaches the target.

const tag = (i: OwnHostInstance, key: string) => i.Tags?.find((t) => t.Key === key)?.Value;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
/** A running or pending slot host or TURN host of the stage, with or without an address. */
const ownHost = (i: OwnHostInstance) => OWN_HOST_STATES.includes(i.State?.Name ?? '') && (!!tag(i, SLOT_TAG) || tag(i, ROLE_TAG) === TURN_ROLE);
const hasPublicIpv4 = (i: OwnHostInstance) => !!i.PublicIpAddress && IPV4.test(i.PublicIpAddress);

/**
 * The own hosts ownHostsTarget() leaves out for lack of a public IPv4 (landing E12b): on platform eks the nodes of
 * running slot pods and the TURN nodes without an ExternalIP (metric NodesWithoutExternalIp, alarm
 * nodes-without-external-ip). Such a host is not in the list, so OwnHostsDrift stays 0 for it.
 */
export function ownHostsWithoutIpv4(instances: readonly OwnHostInstance[]): number {
  return instances.filter((i) => ownHost(i) && !hasPublicIpv4(i)).length;
}

/**
 * The target: one entry per running own host with a public IPv4, TURN hosts first (each relays for every host), then
 * the slot hosts, each group by address. A host without a public IPv4 is left out and reported through `log`.
 */
export function ownHostsTarget(instances: readonly OwnHostInstance[], log: (line: string) => void = () => {}): OwnHostEntry[] {
  const out = new Map<string, OwnHostEntry & { turn: boolean }>();
  for (const i of instances) {
    if (!ownHost(i)) continue;
    const turn = tag(i, ROLE_TAG) === TURN_ROLE;
    const label = turn ? TURN_ROLE : tag(i, SLOT_TAG);
    if (!hasPublicIpv4(i)) {
      log(`own hosts: ${label} ${i.InstanceId ?? '?'} has no public IPv4 yet, not in the list`);
      continue;
    }
    const cidr = `${i.PublicIpAddress}/32`;
    out.set(cidr, { cidr, description: `${label} ${i.InstanceId ?? ''}`.trim(), turn });
  }
  return [...out.values()]
    .sort((a, b) => Number(b.turn) - Number(a.turn) || (a.cidr < b.cidr ? -1 : a.cidr > b.cidr ? 1 : 0))
    .map(({ cidr, description }) => ({ cidr, description }));
}

/**
 * The change that brings `current` (the list's CIDRs) to `target` within `maxEntries`: every entry not in the target
 * goes, every target entry already in the list stays, and new ones are added in target order while there is room.
 */
export function planOwnHosts(current: readonly string[], target: readonly OwnHostEntry[], maxEntries: number): OwnHostsPlan {
  const wanted = new Set(target.map((e) => e.cidr));
  const have = new Set(current);
  const remove = [...have].filter((c) => !wanted.has(c)).sort();
  const room = Math.max(0, maxEntries - (have.size - remove.length));
  const fresh = target.filter((e) => !have.has(e.cidr));
  return { add: fresh.slice(0, room), remove, missing: fresh.slice(room) };
}

/** Entries by which the list and the target differ (missing ones plus stale ones): the metric OwnHostsDrift. */
export function ownHostsDrift(current: readonly string[], target: readonly OwnHostEntry[]): number {
  const wanted = new Set(target.map((e) => e.cidr));
  const have = new Set(current);
  return [...wanted].filter((c) => !have.has(c)).length + [...have].filter((c) => !wanted.has(c)).length;
}
