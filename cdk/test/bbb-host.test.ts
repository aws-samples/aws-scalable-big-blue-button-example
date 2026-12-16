import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { HOST_ASSETS, loadHostLayout, renderCloudConfig, userData } from '../lib/bbb-host';
import { ImageLockError, REPO_ROOT, upstreamFile } from '../lib/upstream-image';

/** The host files of a BigBlueButton slot (assets/bbb-host/) and the pinned upstream file. */

const copyAssets = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-host-'));
  for (const f of fs.readdirSync(HOST_ASSETS)) fs.copyFileSync(path.join(HOST_ASSETS, f), path.join(dir, f));
  return dir;
};
const editLayout = (dir: string, change: (layout: any) => void) => {
  const file = path.join(dir, 'host-files.json');
  const layout = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(layout);
  fs.writeFileSync(file, JSON.stringify(layout));
};
const fakeUpstream = () => Buffer.from('# stand-in for the upstream hook\nputs "x"\n');

describe('host layout', () => {
  test('every file of assets/bbb-host is the template, the layout, or written to the host', () => {
    const written = loadHostLayout(HOST_ASSETS, true).files.map((f) => f.asset).filter(Boolean);
    expect(fs.readdirSync(HOST_ASSETS).sort()).toEqual(['cloud-config.yaml', 'host-files.json', ...written].sort());
  });

  test.each<[string, (l: any) => void, RegExp]>([
    ['two sources', (l) => { l.files[0].empty = true; }, /Caddyfile needs exactly one of asset, upstream or empty/],
    ['missing asset', (l) => { l.files[0].asset = 'nosuch'; }, /asset nosuch is not a file of/],
    ['outside /etc/bbb', (l) => { l.files[0].host = '/etc/caddy/Caddyfile'; }, /must be an absolute path below \/etc\/bbb\//],
    ['unknown upstream file', (l) => { l.files[5].upstream = 'nosuch'; }, /nosuch is not a key of images.lock.json files/],
    ['writable config mount', (l) => { delete l.mounts.find((m: { host: string }) => m.host === '/etc/bbb/caddy')!.readOnly; }, /mount \/etc\/bbb\/caddy must be a written file/],
    ['mount of an unwritten path', (l) => { l.mounts.find((m: { host: string }) => m.host === '/etc/bbb/caddy')!.host = '/etc/bbb/nosuch'; }, /mount \/etc\/bbb\/nosuch must be a written file/],
    ['writable mount of a written file that is not an empty placeholder', (l) => { l.mounts.find((m: { containers: string[] }) => m.containers.includes('default-presentation'))!.host = '/etc/bbb/nginx/no-access-log.nginx'; }, /mount \/etc\/bbb\/nginx\/no-access-log\.nginx must be a written file/],
    ['data outside /var/lib/bbb', (l) => { l.mounts[0].host = '/srv/bbb'; }, /mount \/srv\/bbb must be/],
    ['unknown container', (l) => { l.mounts[0].containers.push('freeswitch'); }, /unknown container freeswitch/],
  ])('a broken layout fails: %s', (_name, change, message) => {
    const dir = copyAssets();
    editLayout(dir, change);
    expect(() => loadHostLayout(dir)).toThrow(message);
  });
});

describe('cloud-config', () => {
  const rendered = renderCloudConfig({ cluster: 'bbb-test', slot: 'g7-2', stunServers: ['turn.example.org:3478', 'stun.example.net:3478'], greenlightHost: 'conference.example.org' }, { upstream: fakeUpstream });

  test('starts with #cloud-config and writes the ECS agent settings of its slot', () => {
    expect(rendered.split('\n').slice(0, 1)).toEqual(['#cloud-config']);
    expect(rendered).toContain('      ECS_CLUSTER=bbb-test\n      ECS_INSTANCE_ATTRIBUTES={"bbb-slot":"g7-2"}\n');
    expect(rendered).not.toMatch(/\$\{/);
  });

  test('each file content is one JSON string: quotes, backslashes and new lines survive', () => {
    const tricky = Buffer.from('a "quoted" \\ line\n\ttab: x\n');
    const out = renderCloudConfig({ cluster: 'c', slot: 's', stunServers: [], greenlightHost: 'conference.example.org' }, { upstream: () => tricky });
    const line = out.split('\n').find((l) => l.startsWith('    content: "a \\"quoted'))!;
    expect(JSON.parse(line.replace(/^ {4}content: /, ''))).toBe(tricky.toString());
    const empty = out.split('\n').filter((l) => l === '    content: ""');
    expect(empty).toHaveLength(loadHostLayout().files.filter((f) => f.empty).length);
  });

  test('livekit.yaml gets its STUN servers as one YAML flow sequence', () => {
    const line = rendered.split('\n').find((l, i, all) => all[i - 2] === '  - path: /etc/bbb/livekit/livekit.yaml')!;
    const yaml: string = JSON.parse(line.replace(/^ {4}content: /, ''));
    expect(yaml).toContain('\n  stun_servers: ["turn.example.org:3478","stun.example.net:3478"]\n');
    expect(yaml).not.toMatch(/\$\{/);
  });

  test('bbb-web may call Greenlight\'s private name and no other (landing RC2A: callbacks through the internal ALB); its default presentation keeps the image\'s own URL, the host itself (landing RC4)', () => {
    const line = rendered.split('\n').find((l, i, all) => all[i - 2] === '  - path: /etc/bbb/bbb-web/bbb-web.custom.properties')!;
    const properties: string = JSON.parse(line.replace(/^ {4}content: /, ''));
    expect(properties.split('\n').filter((l) => l !== '' && !l.startsWith('#'))).toEqual([
      'allowRevealOfBBBVersion=true',
      'fetchUrlAllowedLocalHosts=conference.example.org',
    ]);
    // Landing RC3 pointed it at GitHub, fetched at each meeting start; since RC4 nginx serves the stage's copy.
    expect(properties).not.toMatch(/github/i);
  });

  test('an unknown value in an asset fails', () => {
    const dir = copyAssets();
    fs.appendFileSync(path.join(dir, 'Caddyfile'), '# ${nosuch}\n');
    expect(() => renderCloudConfig({ cluster: 'c', slot: 's', stunServers: [], greenlightHost: 'conference.example.org' }, { dir, upstream: fakeUpstream })).toThrow(/Caddyfile names an unknown value \$\{nosuch\}/);
  });

  test('an unknown value in the template fails', () => {
    const dir = copyAssets();
    fs.appendFileSync(path.join(dir, 'cloud-config.yaml'), '# ${nosuch}\n');
    expect(() => renderCloudConfig({ cluster: 'c', slot: 's', stunServers: [], greenlightHost: 'conference.example.org' }, { dir, upstream: fakeUpstream })).toThrow(/unknown value \$\{nosuch\}/);
  });

  test('user data is gzip and base64 of the cloud-config, and the same for the same input', () => {
    expect(userData(rendered)).toBe(userData(rendered));
    expect(zlib.gunzipSync(Buffer.from(userData(rendered), 'base64')).toString('utf8')).toBe(rendered);
  });
});

describe('pinned upstream file', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'images.lock.json'), 'utf8')).files['scalelite-post-publish'];
  const root = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-'));
    const body = Buffer.from('the pinned file\n');
    const pinned = { ...lock, sha256: createHash('sha256').update(body).digest('hex') };
    fs.writeFileSync(path.join(dir, 'images.lock.json'), JSON.stringify({ images: {}, files: { 'scalelite-post-publish': pinned } }));
    return { dir, body, cache: path.join(dir, 'cache') };
  };

  test('fetched once, checked against its SHA-256, then read from the cache', () => {
    const { dir, body, cache } = root();
    const get = jest.fn(() => body);
    expect(upstreamFile('scalelite-post-publish', { root: dir, cache, get })).toEqual(body);
    expect(upstreamFile('scalelite-post-publish', { root: dir, cache, get })).toEqual(body);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(lock.url);
  });

  test('a file with another hash is refused and never cached', () => {
    const { dir, cache } = root();
    expect(() => upstreamFile('scalelite-post-publish', { root: dir, cache, get: () => Buffer.from('changed upstream\n') })).toThrow(ImageLockError);
    expect(fs.existsSync(cache)).toBe(false);
  });

  test('a cache entry with another hash is fetched again', () => {
    const { dir, body, cache } = root();
    upstreamFile('scalelite-post-publish', { root: dir, cache, get: () => body });
    const [entry] = fs.readdirSync(cache);
    fs.writeFileSync(path.join(cache, entry), 'tampered');
    const get = jest.fn(() => body);
    expect(upstreamFile('scalelite-post-publish', { root: dir, cache, get })).toEqual(body);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test('the lock pins the post-publish hook of Scalelite v1.8.7 by tag URL', () => {
    expect(lock.url).toBe('https://raw.githubusercontent.com/blindsidenetworks/scalelite/v1.8.7/bigbluebutton/scalelite_post_publish.rb');
    expect(lock.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
