// Steps inside the BigBlueButton HTML5 client, found by its data-test attributes, and the WebRTC statistics.
import type { BrowserContext, Page } from 'playwright';
import type { Stat } from './evaluate.ts';

/** Cuts the query of every URL in a text: join URLs carry a checksum and a session token. */
export const cut = (s: unknown): string => String(s).replace(/((?:https?|wss?):\/\/[^\s?"']*)\?[^\s"']*/g, '$1?(cut)');

/** Keeps every RTCPeerConnection of the page in window.__pcs, so that getStats can read them. With `relay`, every
 * connection is made with iceTransportPolicy relay: media can only go through TURN (TURN-1). */
export async function recordPeerConnections(context: BrowserContext, relay = false): Promise<void> {
  await context.addInitScript((relayOnly: boolean) => {
    const w = window as unknown as { __pcs: RTCPeerConnection[]; RTCPeerConnection: typeof RTCPeerConnection };
    const Original = w.RTCPeerConnection;
    w.__pcs = [];
    w.RTCPeerConnection = class extends Original {
      constructor(config?: RTCConfiguration, ...rest: unknown[]) {
        super(relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config, ...(rest as []));
        w.__pcs.push(this);
      }
      // A client that sets its configuration again must not lift the policy.
      override setConfiguration(config?: RTCConfiguration): void {
        super.setConfiguration(relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config);
      }
    };
  }, relay);
}

/** One getStats entry as the page hands it over (plain fields only), with the index of its peer connection. */
export type RawStat = Record<string, unknown> & { pc: number; id: string; type: string };

/** Pure: the entries of getStats reduced to the fields the checks read. A selected pair carries the type of its local
 * candidate (host, srflx, prflx, relay), looked up in the same peer connection (TURN-1). */
export function reduceStats(raw: RawStat[]): Stat[] {
  const types = new Map(raw.filter((s) => s.type === 'local-candidate').map((s) => [`${s.pc}:${s.id}`, s.candidateType as string]));
  const out: Stat[] = [];
  for (const s of raw) {
    const id = `${s.pc}:${s.id}`;
    const n = (k: string) => s[k] as number | undefined;
    if (s.type === 'inbound-rtp') out.push({ t: 'in', id, kind: s.kind as string, bytes: n('bytesReceived'), packets: n('packetsReceived'), lost: n('packetsLost'), jitter: n('jitter'), energy: n('totalAudioEnergy'), frames: n('framesDecoded') });
    else if (s.type === 'outbound-rtp') out.push({ t: 'out', id, kind: s.kind as string, bytes: n('bytesSent'), packets: n('packetsSent'), frames: n('framesEncoded') });
    else if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') out.push({ t: 'pair', id, rtt: n('currentRoundTripTime'), local: types.get(`${s.pc}:${s.localCandidateId}`) });
    else if (s.type === 'remote-inbound-rtp') out.push({ t: 'rin', id, kind: s.kind as string, rtt: n('roundTripTime') });
  }
  return out;
}

export async function readStats(page: Page): Promise<Stat[]> {
  const raw = await page.evaluate(async () => {
    const out: Record<string, unknown>[] = [];
    const pcs = (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? [];
    for (const [i, pc] of pcs.entries()) {
      if (pc.connectionState === 'closed') continue;
      (await pc.getStats()).forEach((s) => out.push({ ...s, pc: i }));
    }
    return out;
  });
  return reduceStats(raw as RawStat[]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until an outbound stream of `kind` sends; returns the milliseconds since `since`, undefined on timeout. */
async function untilSending(page: Page, kind: 'audio' | 'video', since: number, timeoutMs: number): Promise<number | undefined> {
  while (Date.now() - since < timeoutMs) {
    const s = await readStats(page);
    if (s.some((x) => x.t === 'out' && x.kind === kind && ((x.packets ?? 0) > 0 || (x.frames ?? 0) > 0))) return Date.now() - since;
    await sleep(250);
  }
  return undefined;
}

/** The audio dialog that opens with the client is the sign that the client has loaded. */
export async function waitForClient(page: Page, timeoutMs: number): Promise<void> {
  await page.locator('[data-test=joinEchoTestButton]').waitFor({ state: 'visible', timeout: timeoutMs });
}

/** Joins audio with the microphone and unmutes it when the room mutes on start. Returns ms until audio flows. */
export async function joinAudio(page: Page, timeoutMs: number): Promise<number | undefined> {
  const t0 = Date.now();
  await page.locator('[data-test=joinEchoTestButton]').click({ timeout: timeoutMs });
  const unmute = page.locator('[data-test="unmuteMicButton"]');
  await unmute.waitFor({ state: 'visible', timeout: 10_000 }).then(
    () => unmute.click(),
    () => undefined, // not muted on start
  );
  return untilSending(page, 'audio', t0, timeoutMs);
}

/**
 * Mutes the microphone as a participant does, and clicks again when the client ignored the click: right after the
 * audio join the client of BigBlueButton 4.0 sometimes keeps the microphone open on the first click (S1-01c on test1,
 * 2026-11-25: 18 of 24 listeners on Fargate, 4 of 10 on one machine; the second click took in each case). Returns the
 * clicks it took; throws when the microphone is still open after `tries` clicks.
 */
export async function muteMicrophone(page: Pick<Page, 'locator'>, tries = 3, waitMs = 5_000): Promise<number> {
  for (let n = 1; n <= tries; n++) {
    await page.locator('[data-test=muteMicButton]').click({ timeout: 10_000 });
    const muted = await page.locator('[data-test=unmuteMicButton]').waitFor({ state: 'visible', timeout: waitMs }).then(() => true, () => false);
    if (muted) return n;
  }
  throw new Error(`the microphone is still open after ${tries} clicks on mute`);
}

/** Shares the fake camera. Returns ms from the Start sharing click until frames are encoded. */
export async function shareCamera(page: Page, timeoutMs: number): Promise<number | undefined> {
  await page.locator('[data-test=joinVideo]').click({ timeout: timeoutMs });
  const start = page.locator('[data-test=startSharingWebcam]');
  await start.waitFor({ state: 'visible', timeout: timeoutMs });
  await sleep(1000); // the preview needs a moment before Start sharing takes the device
  const t0 = Date.now();
  await start.click();
  return untilSending(page, 'video', t0, timeoutMs);
}

export async function sendChat(page: Page, text: string): Promise<void> {
  await page.locator('#message-input').fill(text);
  await page.locator('[data-test=sendMessageButton]').click();
}

/** Number of distinct `<prefix>NN` tokens in the public chat. */
export async function chatSeen(page: Page, prefix: string): Promise<number> {
  const text = (await page.locator('[data-test=chatMessages]').innerText().catch(() => '')) ?? '';
  return new Set(text.match(new RegExp(`${prefix}\\d+`, 'g')) ?? []).size;
}

/** Clicks the button of the open dialog whose text matches. */
async function confirm(page: Page, label: RegExp, timeoutMs: number): Promise<void> {
  await page.locator('[role=dialog] button, .ReactModal__Content button').filter({ hasText: label }).first().click({ timeout: timeoutMs });
}

/** Moderator: the recording button and its confirmation (start or stop). */
export async function toggleRecording(page: Page, timeoutMs: number): Promise<void> {
  await page.locator('[data-test=recordingIndicator] button').click({ timeout: timeoutMs });
  await page.locator('[data-test=confirmRecordingButton]').click({ timeout: timeoutMs });
}

/** Moderator: Leave menu, End meeting, confirmation. */
export async function endMeeting(page: Page, timeoutMs: number): Promise<void> {
  await page.locator('[data-test=leaveMeetingDropdown]').click({ timeout: timeoutMs });
  await page.locator('[data-test=endMeetingButton]').click({ timeout: timeoutMs });
  await confirm(page, /^\s*(yes|end)/i, timeoutMs);
}

/** Lists the data-test attributes on the page (used in the report when a step's control was not found). */
export async function dataTests(page: Page): Promise<string[]> {
  return page.$$eval('[data-test]', (es) => [...new Set(es.map((e) => e.getAttribute('data-test') ?? ''))].filter(Boolean));
}
