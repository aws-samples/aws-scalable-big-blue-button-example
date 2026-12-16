import { createHash } from 'node:crypto';
import { GetSecretValueCommand, PutSecretValueCommand, ResourceNotFoundException } from '@aws-sdk/client-secrets-manager';
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { UNTIL_DEADLINE_MS, untilAllowed } from './iam-wait.ts';
import type { Bound, Waiting } from './iam-wait.ts';
import { NOT_CREATED, text } from './lifecycle.ts';
import type { Request, Result } from './lifecycle.ts';

/**
 * Deploy helper default-presentation (CDK app and Terraform form; landing RC4): puts BigBlueButton's own default.pdf
 * into a secret of the stage, so that the hosts never fetch it from the internet. The file is LGPL-3.0 content and is
 * never committed; it is fetched at deploy time from the commit of tag v4.0.2 and checked by size and SHA-256.
 *
 * The secret holds the file as base64 (Secrets Manager keeps at most 65,536 bytes of SecretString). ECS hands it to
 * the one-off container default-presentation of each meet task as an ECS secret, and that container writes it to the
 * host file nginx serves as /www/default.pdf (cdk/lib/bbb-slot-generation.ts, DEFAULT_PRESENTATION_START). Secrets
 * Manager, not S3: the hosts run the ECS-optimized AMI, which is built from the AL2023 minimal AMI and has no AWS CLI,
 * so only the ECS agent can read an object of the stage for them, and it reads Secrets Manager.
 *
 * Properties: SecretId, Url, Sha256, Bytes (DEFAULT_PRESENTATION; a new pin changes them and so runs an update).
 * Create and update: when the secret already holds a file with that SHA-256, nothing is fetched. Otherwise the file is
 *   fetched (only from FILE_HOST, no redirect, 30 s, read no further than Bytes; landing RC5), checked, and only then
 *   written; a failed fetch or check fails the deploy and leaves
 *   the stored copy as it was. Delete: nothing (the secret goes with the stage).
 * Data Sha256: the SHA-256 of the stored file.
 * Every call IAM refuses is repeated until IAM has applied the helper role's policy (src/iam-wait.ts), up to
 * UNTIL_DEADLINE_MS less the fetch's timeout after its first refusal, so that the fetch still ends by the deadline.
 */

/** BigBlueButton's default.pdf of v4.0.2 (commit f31e684f of tag v4.0.2), read 2026-11-18. */
export const DEFAULT_PRESENTATION = {
  url: 'https://raw.githubusercontent.com/bigbluebutton/bigbluebutton/f31e684f6eb30722acd09fe457fa34d8ee4d7796/bigbluebutton-config/assets/default.pdf',
  sha256: 'c533f88668ba79bafc665a485abf9b6392ed4faf31c65c895b5d15d3b39a7b06',
  bytes: 42107,
  licence: 'LGPL-3.0',
} as const;

/** The most SecretString holds; base64 makes 4 bytes of 3. */
export const SECRET_LIMIT = 65536;
const FETCH_TIMEOUT_MS = 30_000;
/** The one host the helper fetches from: the pin names a commit there, and nothing else is ever asked. */
export const FILE_HOST = 'raw.githubusercontent.com';

export interface DefaultPresentationDeps extends Waiting {
  readonly secrets: Pick<SecretsManagerClient, 'send'>;
  readonly fetch: (url: string, init: { redirect: 'error'; signal: AbortSignal }) => Promise<{ status: number; body: AsyncIterable<Uint8Array> | null }>;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** The SHA-256 of the file the secret holds, or undefined (no value yet, the deploy's placeholder, or no base64). */
async function stored(deps: DefaultPresentationDeps, secretId: string, bound: Bound): Promise<string | undefined> {
  try {
    const { SecretString } = await untilAllowed('GetSecretValue', () => deps.secrets.send(new GetSecretValueCommand({ SecretId: secretId })), bound, deps);
    if (!SecretString || !/^[A-Za-z0-9+/]+={0,2}$/.test(SecretString)) return undefined;
    return sha256(Buffer.from(SecretString, 'base64'));
  } catch (e) {
    if (e instanceof ResourceNotFoundException) return undefined;
    throw e;
  }
}

export async function defaultPresentationHelper(request: Request, deps: DefaultPresentationDeps): Promise<Result> {
  if (request.action === 'delete') return { physicalId: request.physicalId ?? NOT_CREATED };
  const p = request.properties;
  const secretId = text(p, 'SecretId');
  const url = text(p, 'Url');
  const want = text(p, 'Sha256');
  const bytes = Number(text(p, 'Bytes'));
  if (!url.startsWith('https://')) throw new Error(`default.pdf: ${url} is no https:// URL`);
  if (new URL(url).hostname !== FILE_HOST) throw new Error(`default.pdf: ${url} is not on ${FILE_HOST}`);
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error(`default.pdf: ${want} is no SHA-256`);
  if (!Number.isInteger(bytes) || bytes < 1 || Math.ceil(bytes / 3) * 4 > SECRET_LIMIT) throw new Error(`default.pdf: ${bytes} bytes do not fit a secret (at most ${SECRET_LIMIT} bytes of base64)`);
  const result: Result = { physicalId: want, data: { Sha256: want } };
  const bound = { deadline: request.deadline, waitMs: UNTIL_DEADLINE_MS - FETCH_TIMEOUT_MS };

  if ((await stored(deps, secretId, bound)) === want) {
    deps.log(`default.pdf: the secret holds the file with SHA-256 ${want} already; nothing fetched`);
    return result;
  }
  const failed = (why: string) => new Error(`default.pdf: ${why} (${url}). The deploy stops; a stage that has the file keeps its stored copy.`);
  let response;
  try {
    response = await deps.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw failed(`the download failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (response.status !== 200) throw failed(`the server answered ${response.status}`);
  // Read no further than the pinned size: a larger answer is refused before it fills the function's memory.
  const chunks: Buffer[] = [];
  let read = 0;
  for await (const chunk of response.body ?? []) {
    read += chunk.length;
    if (read > bytes) throw failed(`more than ${bytes} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  const file = Buffer.concat(chunks);
  if (file.length !== bytes) throw failed(`${file.length} bytes instead of ${bytes}`);
  const got = sha256(file);
  if (got !== want) throw failed(`SHA-256 ${got} instead of ${want}`);
  await untilAllowed('PutSecretValue', () => deps.secrets.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: file.toString('base64') })), bound, deps);
  deps.log(`default.pdf: fetched ${bytes} bytes, SHA-256 ${want}, stored in the secret`);
  return result;
}
