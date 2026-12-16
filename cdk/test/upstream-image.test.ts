import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONTAINER_IMAGES } from '../lib/bbb-slot-generation';
import { HOST_IMAGE_KEYS, IMAGE_KEYS, ImageKey, ImageLockError, loadImageLock, REPO_ROOT, SHARED_IMAGE_KEYS, upstreamImage } from '../lib/upstream-image';

/** A copy of the real lock files and schema in a temp dir, with one change to the image lock and the generations lock. */
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function lockWith(change: (lock: any, generations: any) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-lock-'));
  dirs.push(dir);
  fs.copyFileSync(path.join(REPO_ROOT, 'images.lock.schema.json'), path.join(dir, 'images.lock.schema.json'));
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8'));
  const lock = read('images.lock.json');
  const generations = read('generations.lock.json');
  change(lock, generations.generations);
  fs.writeFileSync(path.join(dir, 'images.lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(dir, 'generations.lock.json'), JSON.stringify(generations));
  return dir;
}
/** The set g1 runs. */
const SET = loadImageLock().generations.g1;

describe('upstream images', () => {
  test('every key resolves to a name:tag@sha256 reference, a host image from a set', () => {
    for (const key of SHARED_IMAGE_KEYS) expect(upstreamImage(key)).toMatch(/^[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    for (const key of HOST_IMAGE_KEYS) expect(upstreamImage(key, SET)).toMatch(/^[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(upstreamImage('bbb-web', 'bbb-v4.0.2')).toMatch(/^alangecker\/bbb-docker-web:v4\.0\.2@sha256:/);
    expect(() => upstreamImage('bbb-web')).toThrow(/name its image set/);
  });

  test('an unknown key throws', () => {
    expect(() => upstreamImage('bbb-nosuch' as ImageKey)).toThrow(/unknown upstream image "bbb-nosuch"/);
    expect(() => upstreamImage('toString' as ImageKey)).toThrow(ImageLockError);
  });

  test('the host keys are exactly the images of the slot hosts\' containers; the rest are shared', () => {
    expect([...HOST_IMAGE_KEYS].sort()).toEqual([...new Set(Object.values(CONTAINER_IMAGES))].sort());
    expect([...IMAGE_KEYS].sort()).toEqual([...HOST_IMAGE_KEYS, ...SHARED_IMAGE_KEYS].sort());
    expect(new Set(IMAGE_KEYS).size).toBe(IMAGE_KEYS.length);
  });

  test('the committed lock: every generation names a set, every set has a generation and names its upstream state', () => {
    const lock = loadImageLock();
    expect(Object.keys(lock.generations)).toContain('g1');
    for (const set of Object.values(lock.generations)) expect(Object.keys(lock.sets)).toContain(set);
    for (const [name, set] of Object.entries(lock.sets)) {
      expect([name, Object.values(lock.generations).includes(name)]).toEqual([name, true]);
      expect(set.upstream).toMatch(/^[a-z0-9-]+\/[a-z0-9-]+@/);
    }
  });

  test.each<[string, (lock: any, generations: any) => void, RegExp]>([
    ['a tag without digest', (l) => { l.hostImageSets[SET].images['bbb-web'].ref = 'alangecker/bbb-docker-web:v4.0.2'; }, /\/hostImageSets\/bbb-v4\.0\.2\/images\/bbb-web\/ref must match pattern/],
    ['a short digest', (l) => { l.images.coturn.ref = 'coturn/coturn:4.18.0-alpine@sha256:c29135c08565'; }, /\/images\/coturn\/ref must match pattern/],
    ['an unknown role', (l) => { l.images.coturn.role = 'edge'; }, /\/images\/coturn\/role must be equal to one of the allowed values/],
    ['a missing shared image', (l) => { delete l.images.greenlight; }, /missing images: greenlight/],
    ['an extra shared image', (l) => { l.images.extra = l.images.coturn; }, /images not in SHARED_IMAGE_KEYS .*: extra/],
    ['a host image among the shared ones', (l) => { l.images.redis = l.hostImageSets[SET].images.redis; }, /images not in SHARED_IMAGE_KEYS .*: redis/],
    ['a set without hostImageSets', (l) => { delete l.hostImageSets; }, /must have required property 'hostImageSets'/],
    ['a set without its upstream state', (l) => { delete l.hostImageSets[SET].upstream; }, /\/hostImageSets\/bbb-v4\.0\.2 must have required property 'upstream'/],
    ['a set missing a mandatory key', (l) => { delete l.hostImageSets[SET].images.alpine; }, /image set bbb-v4\.0\.2: missing images: alpine/],
    ['a set with an unknown key', (l) => { l.hostImageSets[SET].images.coturn = l.images.coturn; }, /image set bbb-v4\.0\.2: images not in HOST_IMAGE_KEYS .*: coturn/],
    ['a generation pointing at an unknown set', (_l, g) => { g.g1.images = 'bbb-v9'; }, /generation g1: image set "bbb-v9" is not in images.lock.json hostImageSets/],
    ['a generation without a set', (_l, g) => { delete g.g1.images; }, /generation g1 names no image set/],
    ['a set no generation points at', (l) => { l.hostImageSets['bbb-v4.0.3'] = l.hostImageSets[SET]; }, /image set bbb-v4\.0\.3: no generation of generations.lock.json points at it/],
  ])('loadImageLock rejects %s', (_name, change, message) => {
    expect(() => loadImageLock(lockWith(change))).toThrow(message);
  });

  test('loadImageLock takes a second set when a generation points at it', () => {
    const dir = lockWith((l, g) => { l.hostImageSets['bbb-v4.0.3'] = l.hostImageSets[SET]; g.g2 = { ...g.g1, images: 'bbb-v4.0.3' }; });
    expect(Object.keys(loadImageLock(dir).sets).sort()).toEqual(['bbb-v4.0.2', 'bbb-v4.0.3']);
  });

  test('loadImageLock reports a missing file', () => {
    expect(() => loadImageLock(os.tmpdir())).toThrow(/images.lock.schema.json cannot be read/);
  });
});
