import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';

/**
 * The upstream images the deployment pulls, read from images.lock.json at repository level and checked
 * against images.lock.schema.json. No network: the digests in the file were read from the registry
 * when it was last refreshed. tools/licence-check.mjs (rule 4) accepts no image reference outside it.
 */

export const REPO_ROOT = path.join(__dirname, '..', '..');

/**
 * The images a BigBlueButton slot host pulls (CONTAINER_IMAGES of bbb-slot-generation.ts): every set of
 * images.lock.json hostImageSets has each of them and no other. A generation runs the set generations.lock.json
 * names for it, so a new BigBlueButton version is a new set and leaves a deployed generation unchanged.
 */
export const HOST_IMAGE_KEYS = [
  'bbb-web', 'bbb-apps-akka', 'bbb-graphql-server', 'bbb-graphql-middleware', 'bbb-graphql-actions', 'bbb-webrtc-sfu',
  'bbb-nginx', 'bbb-livekit', 'bbb-recordings', 'bbb-webrtc-recorder', 'bbb-shared-notes-server', 'bbb-export-annotations',
  'bbb-caddy', 'postgres', 'redis', 'alpine',
] as const;
/** The images outside the slot hosts (TURN, Fargate), the keys of images.lock.json images; they may change in place. */
export const SHARED_IMAGE_KEYS = [
  'collabora', 'coturn', 'greenlight', 'scalelite-api', 'scalelite-nginx', 'scalelite-poller', 'scalelite-recording-importer',
] as const;
/** Every image key; loading fails when the file has other keys. */
export const IMAGE_KEYS = [...HOST_IMAGE_KEYS, ...SHARED_IMAGE_KEYS] as const;
export type HostImageKey = (typeof HOST_IMAGE_KEYS)[number];
export type SharedImageKey = (typeof SHARED_IMAGE_KEYS)[number];
export type ImageKey = (typeof IMAGE_KEYS)[number];
export const isHostImageKey = (key: string): key is HostImageKey => (HOST_IMAGE_KEYS as readonly string[]).includes(key);

export interface LockedImage {
  /** name:tag@sha256:<digest> */
  readonly ref: string;
  readonly kind: 'index' | 'manifest';
  readonly architectures: readonly string[];
  readonly role: string;
  readonly readAt: string;
  readonly source: string;
  readonly note?: string;
}

export class ImageLockError extends Error {}

/** One host image set (images.lock.json hostImageSets): the upstream compose state it was read from and its images. */
export interface HostImageSet {
  readonly upstream: string;
  readonly description?: string;
  readonly images: Readonly<Record<HostImageKey, LockedImage>>;
}

/** images.lock.json with generations.lock.json's choice of set per generation. */
export interface ImageLock {
  readonly images: Readonly<Record<SharedImageKey, LockedImage>>;
  readonly sets: Readonly<Record<string, HostImageSet>>;
  /** Generation (gN) to the name of its host image set. */
  readonly generations: Readonly<Record<string, string>>;
}

const keyProblems = (prefix: string, keys: string[], want: readonly string[], list: string): string[] => {
  const missing = want.filter((k) => !keys.includes(k));
  const extra = keys.filter((k) => !want.includes(k));
  return [
    ...(missing.length ? [`${prefix}missing images: ${missing.join(', ')}`] : []),
    ...(extra.length ? [`${prefix}images not in ${list} (cdk/lib/upstream-image.ts): ${extra.join(', ')}`] : []),
  ];
};

/**
 * Reads and checks images.lock.json and the image set of each generation in generations.lock.json, both in `root`;
 * throws one ImageLockError that lists every problem. Each set has exactly HOST_IMAGE_KEYS, images exactly
 * SHARED_IMAGE_KEYS; each generation names a set that exists, and each set has a generation (a set goes when its last
 * generation leaves generations.lock.json, which happens only on the owner's word).
 */
export function loadImageLock(root = REPO_ROOT): ImageLock {
  const read = (file: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    } catch (e) {
      throw new ImageLockError(`${file} cannot be read: ${(e as Error).message}`);
    }
  };
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(read('images.lock.schema.json') as object);
  const lock = read('images.lock.json') as { images: Record<SharedImageKey, LockedImage>; hostImageSets: Record<string, HostImageSet> };
  const generations = Object.fromEntries(Object.entries((read('generations.lock.json') as { generations: Record<string, { images?: unknown }> }).generations)
    .map(([g, e]) => [g, e.images]));
  const errors = validate(lock) ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
  if (errors.length === 0) {
    errors.push(...keyProblems('', Object.keys(lock.images), SHARED_IMAGE_KEYS, 'SHARED_IMAGE_KEYS'));
    for (const [name, set] of Object.entries(lock.hostImageSets)) {
      errors.push(...keyProblems(`image set ${name}: `, Object.keys(set.images), HOST_IMAGE_KEYS, 'HOST_IMAGE_KEYS'));
    }
    for (const [g, set] of Object.entries(generations)) {
      if (typeof set !== 'string') errors.push(`generation ${g} names no image set (field images of generations.lock.json)`);
      else if (!Object.hasOwn(lock.hostImageSets, set)) errors.push(`generation ${g}: image set ${JSON.stringify(set)} is not in images.lock.json hostImageSets`);
    }
    for (const name of Object.keys(lock.hostImageSets)) {
      if (!Object.values(generations).includes(name)) errors.push(`image set ${name}: no generation of generations.lock.json points at it`);
    }
  }
  if (errors.length) throw new ImageLockError(`images.lock.json is invalid:\n  - ${errors.join('\n  - ')}`);
  return { images: lock.images, sets: lock.hostImageSets, generations: generations as Record<string, string> };
}

/**
 * The lock entry of an image: a host image from the named set (required), a shared image from images (no set).
 * Throws on an unknown key or set.
 */
export function lockedImage(lock: ImageLock, key: ImageKey, set?: string): LockedImage {
  if (isHostImageKey(key)) {
    if (set === undefined) throw new ImageLockError(`${key} is an image of the slot hosts: name its image set`);
    if (!Object.hasOwn(lock.sets, set)) throw new ImageLockError(`unknown image set ${JSON.stringify(set)}; known: ${Object.keys(lock.sets).join(', ')}`);
    return lock.sets[set].images[key];
  }
  if (!Object.hasOwn(lock.images, key)) throw new ImageLockError(`unknown upstream image ${JSON.stringify(key)}; known: ${IMAGE_KEYS.join(', ')}`);
  if (set !== undefined) throw new ImageLockError(`${key} is no image of the slot hosts and has no image set (got ${JSON.stringify(set)})`);
  return lock.images[key as SharedImageKey];
}

/**
 * Every image of the lock with the label the parity checks use: the key for a shared image, <set>/<key> for one of a
 * host image set (terraform/modules/config output images.by_key has the same labels).
 */
export function lockEntries(lock: ImageLock): { label: string; key: ImageKey; set?: string; entry: LockedImage }[] {
  const keys = <T extends object>(o: T) => Object.keys(o) as (keyof T & ImageKey)[];
  return [
    ...keys(lock.images).map((key) => ({ label: key, key, entry: lock.images[key] })),
    ...Object.keys(lock.sets).sort().flatMap((set) => keys(lock.sets[set].images).map((key) => ({ label: `${set}/${key}`, key, set, entry: lock.sets[set].images[key] }))),
  ];
}

let cached: ImageLock | undefined;

/** The digest-pinned reference (name:tag@sha256:...) of an upstream image (`set`: for a host image); throws on an unknown key. */
export function upstreamImage(key: ImageKey, set?: string): string {
  cached ??= loadImageLock();
  return lockedImage(cached, key, set).ref;
}

/**
 * The ECR pull-through cache rules: the repository prefix in this account
 * and the upstream registry behind it.
 */
export const CACHE_RULES = {
  'docker-hub': { upstreamRegistry: 'docker-hub', upstreamRegistryUrl: 'registry-1.docker.io' },
  'ecr-public': { upstreamRegistry: 'ecr-public', upstreamRegistryUrl: 'public.ecr.aws' },
} as const;
export type CacheRule = keyof typeof CACHE_RULES;

const REF = /^(?<name>[a-z0-9]+(?:[._/-][a-z0-9]+)*):(?<tag>[\w][\w.-]*)@(?<digest>sha256:[0-9a-f]{64})$/;

/** A lock reference split into its parts; the schema has already checked the form. */
export function parseRef(ref: string): { name: string; tag: string; digest: string } {
  const m = REF.exec(ref);
  if (!m?.groups) throw new ImageLockError(`image reference ${JSON.stringify(ref)} is not name:tag@sha256:<digest>`);
  return { name: m.groups.name, tag: m.groups.tag, digest: m.groups.digest };
}

/**
 * The repository in this account's registry that serves a lock reference through the pull-through cache.
 * A Docker Official Image (a Docker Hub name without a namespace, such as postgres or redis) comes from its
 * copy on ECR Public, docker/library/<name>, without credentials; every other image comes from Docker Hub.
 */
export function cachedRepository(ref: string): { rule: CacheRule; repositoryName: string } {
  const { name } = parseRef(ref);
  return name.includes('/')
    ? { rule: 'docker-hub', repositoryName: `docker-hub/${name}` }
    : { rule: 'ecr-public', repositoryName: `ecr-public/docker/library/${name}` };
}

/** The repositories the lock entries need, each once (several tags of one image share a repository), sorted. */
export function cachedRepositories(entries: readonly LockedImage[]): string[] {
  return [...new Set(entries.map((e) => cachedRepository(e.ref).repositoryName))].sort();
}

/**
 * The in-account reference of a lock entry: <account>.dkr.ecr.<region>.<url suffix>/<repository>@sha256:<digest>.
 * Pulled by digest only, without the tag, the form the ECS documentation gives for an ECR image by digest.
 */
export function cachedImage(ref: string, account: string, region: string, urlSuffix: string): string {
  return `${account}.dkr.ecr.${region}.${urlSuffix}/${cachedRepository(ref).repositoryName}@${parseRef(ref).digest}`;
}

/**
 * The reference of a Docker Hub lock entry pulled straight from Docker Hub, without a cache:
 * docker.io/<name>:<tag>@sha256:<digest>, the lock reference with the registry in front. The digest decides
 * what is pulled; the tag stays for the reader. Only for the docker-hub rule, whose names have a namespace.
 */
export function directImage(ref: string): string {
  if (cachedRepository(ref).rule !== 'docker-hub') throw new ImageLockError(`${ref} is not a Docker Hub image with a namespace`);
  return `docker.io/${ref}`;
}

/** The keys of the `files` section of images.lock.json. */
export const FILE_KEYS = ['scalelite-post-publish'] as const;
export type FileKey = (typeof FILE_KEYS)[number];

export interface LockedFile {
  readonly url: string;
  readonly sha256: string;
  readonly licence: string;
  readonly readAt: string;
  readonly note?: string;
}

/** Where fetched upstream files are kept by hash (git-ignored, outside every committed path). */
export const UPSTREAM_CACHE = path.join(REPO_ROOT, '.cache', 'upstream');

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/**
 * GET of one URL in a child Node process, so that synth stays synchronous. No shell; the URL is an argument.
 * NODE_USE_ENV_PROXY makes Node's fetch honour HTTPS_PROXY where a CI runner sets one.
 */
function httpsGet(url: string): Buffer {
  const script = 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); process.stdout.write(Buffer.from(await r.arrayBuffer())); })';
  return execFileSync(process.execPath, ['-e', script, url], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
  });
}

/**
 * The bytes of a pinned upstream file (images.lock.json `files`): from the cache when its hash matches, else fetched
 * from its URL and checked against the pinned SHA-256. A mismatch is never used and never cached.
 */
export function upstreamFile(key: FileKey, options: { root?: string; cache?: string; get?: (url: string) => Buffer } = {}): Buffer {
  const root = options.root ?? REPO_ROOT;
  const files = (JSON.parse(fs.readFileSync(path.join(root, 'images.lock.json'), 'utf8')) as { files?: Record<string, LockedFile> }).files ?? {};
  if (!Object.hasOwn(files, key)) throw new ImageLockError(`images.lock.json has no file ${JSON.stringify(key)}`);
  const { url, sha256: pinned } = files[key];
  const cached = path.join(options.cache ?? UPSTREAM_CACHE, pinned);
  if (fs.existsSync(cached)) {
    const data = fs.readFileSync(cached);
    if (sha256(data) === pinned) return data;
  }
  let data: Buffer;
  try {
    data = (options.get ?? httpsGet)(url);
  } catch (e) {
    throw new ImageLockError(`${key}: cannot fetch ${url} (synth needs the network once; the file is then cached in ${path.relative(root, path.dirname(cached))}): ${(e as Error).message}`);
  }
  const got = sha256(data);
  if (got !== pinned) throw new ImageLockError(`${key}: ${url} has SHA-256 ${got}, images.lock.json pins ${pinned}; not used`);
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.writeFileSync(cached, data);
  return data;
}
