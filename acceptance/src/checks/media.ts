// AUD-1 and VID-1: judged on what the meeting session measured (meeting.ts). Pure.
import { type CheckResult, result } from '../core/check.ts';
import type { WindowFacts } from '../core/evaluate.ts';

export interface BotMedia {
  name: string;
  audioMs?: number;
  videoMs?: number;
  facts?: WindowFacts;
}

const LIMIT_MS = 20_000;

export function audioCheck(bots: BotMedia[]): CheckResult {
  const others = bots.length - 1;
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = {};
  for (const b of bots) {
    m[`${b.name} audio ms`] = b.audioMs ?? 'none';
    m[`${b.name} streams with sound`] = b.facts?.inAudioWithSound ?? 0;
    m[`${b.name} jitter ms`] = b.facts?.maxAudioJitterMs ?? 'none';
    m[`${b.name} loss %`] = b.facts?.maxLossPct ?? 'none';
    if (b.audioMs === undefined || b.audioMs > LIMIT_MS) problems.push(`${b.name}: no audio within ${LIMIT_MS} ms`);
    if (!b.facts?.outAudio) problems.push(`${b.name} sends no audio`);
    if ((b.facts?.inAudioWithSound ?? 0) < others) problems.push(`${b.name} hears ${b.facts?.inAudioWithSound ?? 0} of ${others}`);
  }
  return result('AUD-1', 'audio with the microphone: every bot hears every other', 'smoke', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export function videoCheck(bots: BotMedia[]): CheckResult {
  const others = bots.length - 1;
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = {};
  for (const b of bots) {
    m[`${b.name} camera ms`] = b.videoMs ?? 'none';
    m[`${b.name} pictures received`] = b.facts?.inVideoRising ?? 0;
    if (b.videoMs === undefined || b.videoMs > LIMIT_MS) problems.push(`${b.name}: camera not on within ${LIMIT_MS} ms`);
    if ((b.facts?.inVideoRising ?? 0) < others) problems.push(`${b.name} sees ${b.facts?.inVideoRising ?? 0} of ${others} cameras`);
  }
  return result('VID-1', 'camera: every bot sees every other', 'smoke', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}
