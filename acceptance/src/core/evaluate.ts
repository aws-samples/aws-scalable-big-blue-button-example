// WebRTC statistics of a bot and what two readings say about the time between them. Pure.

/** One RTCStats entry, reduced to the fields the checks read. `id` is unique per page (peer connection index + stats id). */
export interface Stat {
  t: 'in' | 'out' | 'pair' | 'rin';
  id: string;
  kind?: string;
  bytes?: number;
  packets?: number;
  lost?: number;
  jitter?: number; // seconds
  energy?: number; // totalAudioEnergy
  frames?: number;
  rtt?: number; // seconds
  /** For a selected candidate pair: the type of its local candidate (host, srflx, prflx, relay). */
  local?: string;
}

export interface Check {
  check: string;
  pass: boolean;
  value: string;
  limit: string;
}

const delta = (s1: Stat[], s2: Stat[], t: Stat['t'], kind: string) => {
  const before = new Map(s1.filter((s) => s.t === t && s.kind === kind).map((s) => [s.id, s]));
  return s2
    .filter((s) => s.t === t && s.kind === kind)
    .map((s) => {
      const b = before.get(s.id);
      return {
        now: s,
        bytes: (s.bytes ?? 0) - (b?.bytes ?? 0),
        packets: (s.packets ?? 0) - (b?.packets ?? 0),
        lost: (s.lost ?? 0) - (b?.lost ?? 0),
        energy: (s.energy ?? 0) - (b?.energy ?? 0),
        frames: (s.frames ?? 0) - (b?.frames ?? 0),
      };
    });
};

/** Nearest-rank percentile of the defined values. */
export function percentile(values: (number | undefined)[], p: number): number | undefined {
  const v = values.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return undefined;
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}

const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

/** What two getStats readings of one bot say about the time between them. */
export interface WindowFacts {
  inAudioRising: number;
  inAudioWithSound: number;
  /** Inbound video streams whose bytes and decoded frames rise. */
  inVideoRising: number;
  outAudio: boolean;
  outVideo: boolean;
  maxLossPct: number;
  maxAudioJitterMs: number;
  maxRttMs: number;
}

export function windowFacts(s1: Stat[], s2: Stat[]): WindowFacts {
  const inA = delta(s1, s2, 'in', 'audio');
  const inV = delta(s1, s2, 'in', 'video');
  const outA = delta(s1, s2, 'out', 'audio');
  const outV = delta(s1, s2, 'out', 'video');
  const rising = (d: { bytes: number }[]) => d.filter((x) => x.bytes > 0).length;
  const lossPct = [...inA, ...inV].map((x) => (x.lost + x.packets > 0 ? (100 * Math.max(0, x.lost)) / (x.lost + x.packets) : 0));
  const jitter = inA.filter((x) => x.bytes > 0).map((x) => (x.now.jitter ?? 0) * 1000);
  const rtt = s2.filter((s) => (s.t === 'pair' || s.t === 'rin') && typeof s.rtt === 'number').map((s) => (s.rtt as number) * 1000);
  return {
    inAudioRising: rising(inA),
    inAudioWithSound: inA.filter((x) => x.energy > 0).length,
    inVideoRising: inV.filter((x) => x.bytes > 0 && x.frames > 0).length,
    outAudio: outA.some((x) => x.packets > 0),
    outVideo: outV.some((x) => x.frames > 0 || x.bytes > 0),
    maxLossPct: round(Math.max(0, ...lossPct), 2),
    maxAudioJitterMs: round(Math.max(0, ...jitter)),
    maxRttMs: round(Math.max(0, ...rtt)),
  };
}

/** Pure: the local candidate types of the selected pairs of one bot (host, srflx, prflx, relay; TURN-1 and TURN-2). */
export const pairTypes = (stats: Stat[]): string[] => stats.filter((s) => s.t === 'pair').map((s) => s.local ?? 'unknown');
