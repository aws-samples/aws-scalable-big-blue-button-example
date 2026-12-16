import { CHAT_MESSAGE_MAX, probe, PROBE_CALLS } from '../probe.ts';
import type { ProbeCalls, ProbeConfig, ProbeResponse, Transport } from '../probe.ts';

/**
 * The probe function's entry point (src/probe.ts holds the rules). Configured only through the environment:
 *   PROBE_DOMAIN    config domain (scalelite.<domain>, gN-k.bbb.<domain>)
 *   PROBE_VPC_CIDR  the VPC's IPv4 range, the only addresses of the Terminating:Wait exception
 *   PROBE_CALLS     scaler or retention: which allowlist (two functions, one per caller)
 *   PROBE_CHAT_MESSAGE  JSON: the text sendChatMessage may carry, or null (none; always null for retention)
 */
export const PROBE_ENV = {
  PROBE_DOMAIN: 'config domain: the probe fetches only scalelite.<domain> and gN-k.bbb.<domain>',
  PROBE_VPC_CIDR: "the VPC's IPv4 range: private host addresses for the Terminating:Wait exception lie inside it",
  PROBE_CALLS: "scaler: the scaler's Scalelite and host calls; retention: only Scalelite's getRecordings and deleteRecordings, one recording per call",
  PROBE_CHAT_MESSAGE: 'JSON: maintenance.chatMessage, the only text sendChatMessage may carry, or null: no sendChatMessage',
} as const;

export function probeConfig(env: Readonly<Record<string, string | undefined>>): ProbeConfig {
  const missing = Object.keys(PROBE_ENV).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`probe environment: ${missing.join(', ')} missing`);
  if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(env.PROBE_VPC_CIDR!)) throw new Error('probe environment: PROBE_VPC_CIDR is not an IPv4 CIDR');
  if (!(PROBE_CALLS as readonly string[]).includes(env.PROBE_CALLS!)) throw new Error(`probe environment: PROBE_CALLS must be one of ${PROBE_CALLS.join(', ')}`);
  let chat: unknown;
  try {
    chat = JSON.parse(env.PROBE_CHAT_MESSAGE!);
  } catch {
    chat = undefined;
  }
  if (chat !== null && !(typeof chat === 'string' && chat.length > 0 && chat.length <= CHAT_MESSAGE_MAX)) {
    throw new Error(`probe environment: PROBE_CHAT_MESSAGE must be null or a JSON string of 1 to ${CHAT_MESSAGE_MAX} characters`);
  }
  if (chat !== null && env.PROBE_CALLS !== 'scaler') throw new Error('probe environment: PROBE_CHAT_MESSAGE only for PROBE_CALLS=scaler');
  return { domain: env.PROBE_DOMAIN!, vpcCidr: env.PROBE_VPC_CIDR!, calls: env.PROBE_CALLS as ProbeCalls, ...(chat !== null ? { chatMessage: chat as string } : {}) };
}

export function probeHandler(config: () => ProbeConfig, transport: Transport, log: (line: string) => void): (event: unknown) => Promise<ProbeResponse> {
  return (event) => probe(event, config(), transport, log);
}
