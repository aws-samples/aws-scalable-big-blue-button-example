import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { eksGenerationHash, eksGenerationResources, generationHash, generationResources, loadGenerationsLock } from '../lib/generation-lock';
import { ImageLock, loadImageLock } from '../lib/upstream-image';

/**
 * generation-freeze: what a generation runs never changes once it exists. A change to its task
 * definitions or daemon services restarts the tasks and ends every meeting on its hosts; a new BigBlueButton version
 * or host configuration is a new generation. The hashes are of the example config's synth.
 * A locked generation's hash is the same alone, next to another generation and as the one of bbb.retiring;
 * the lock covers the variants a stage may set that reach the tasks or services (recording off, debugAccess on), and
 * the user data of the generation's launch templates.
 * owner-order: 2026-11-13 (two generations side by side, max 8 hosts per generation; answered by the owner)
 * Each generation runs the host image set generations.lock.json names; the neighbour runs a set of its own
 * (another bbb-web), a change of that set leaves a locked generation's hash alone, pointing it at another set does not.
 * owner-order: 2026-11-15
 */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
const lock = loadGenerationsLock();
/** A generation that is not locked, to stand next to a locked one: one above the highest. */
const neighbour = `g${Math.max(...Object.keys(lock).map((g) => Number(g.slice(1)))) + 1}`;
const images = loadImageLock();
/** A set like `base` with another bbb-web digest. */
const otherSet = (base: string, c: string) => ({ ...images.sets[base], images: { ...images.sets[base].images,
  'bbb-web': { ...images.sets[base].images['bbb-web'], ref: images.sets[base].images['bbb-web'].ref.replace(/@sha256:.*/, `@sha256:${c.repeat(64)}`) } } });
/** The repository's image lock, and a set for the neighbour: what a new BigBlueButton version would bring. */
const withNeighbour = (sets: Record<string, ReturnType<typeof otherSet>> = {}, generations: Record<string, string> = {}): ImageLock => ({
  ...images,
  sets: { ...images.sets, 'neighbour-set': otherSet(images.generations.g1, 'e'), ...sets },
  generations: { ...images.generations, [neighbour]: 'neighbour-set', ...generations },
});

type Raw = Record<string, any>;
const synth = (change: (raw: Raw) => void = () => undefined, imageLock = withNeighbour()) => {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  return Template.fromStack(buildApp(newApp(), parseConfig(stage, raw, [...Object.keys(lock), neighbour]), { imageLock }).Media).toJSON() as { Resources: Record<string, any> };
};

/**
 * What a stage may set that reaches a generation's task definitions, services or host user data. recording.offHost on
 * since landing S1-06c, collabora on since landing S1-04 (the slot hosts hand off after sanity; the worker itself is no part of a generation).
 */
const VARIANTS: Record<string, { recording: boolean; change: (raw: Raw) => void }> = {
  example: { recording: true, change: () => undefined },
  'recording off': { recording: false, change: (r) => { r.bbb.recording = false; } },
  'debugAccess on': { recording: true, change: (r) => { r.debugAccess = true; } },
  'hostMetrics on': { recording: true, change: (r) => { r.hostMetrics = true; } },
  'recording.offHost on': { recording: true, change: (r) => { r.recording = { offHost: true }; } },
  // Since landing S1-04: bbb-web's own office conversion and COLLABORA_URL (the Collabora service is no part of a generation).
  'collabora on': { recording: true, change: (r) => { r.collabora = { enabled: true }; } },
};

/** Platform eks (landing E06): config/valid/eks.json in the preview (-c eksPreview=true), its Media stack. */
const synthEks = (change: (raw: Raw) => void = () => undefined, imageLock = withNeighbour()) => {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('eks', path.join(CONFIG_DIR, 'valid'))));
  change(raw);
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  // Landing F11: the loader refuses recording.offHost with platform eks until an eks recording worker exists; the
  // variant stays in the hash, parsed without the block and with it set afterwards.
  const { recording, ...rest } = raw;
  const config = { ...parseConfig(stage, rest, [...Object.keys(lock), neighbour]), ...(recording ? { recording } : {}) };
  return Template.fromStack(buildApp(app, config, { imageLock }).Media).toJSON() as { Resources: Record<string, any> };
};
/** What a stage of platform eks may set that reaches a generation's slot objects. */
const EKS_VARIANTS: Record<string, { recording: boolean; change: (raw: Raw) => void }> = {
  eks: { recording: true, change: () => undefined },
  'recording off': { recording: false, change: (r) => { r.bbb.recording = false; } },
  'recording.offHost on': { recording: true, change: (r) => { r.recording = { offHost: true }; } },
  'collabora on': { recording: true, change: (r) => { r.collabora = { enabled: true }; } },
  'no TURN hosts': { recording: true, change: (r) => { r.turn.hosts = 0; } },
};
const eksLockHash = (generation: string) => createHash('sha256').update(JSON.stringify(Object.entries(EKS_VARIANTS).map(([name, v]) =>
  [name, eksGenerationHash(synthEks((r) => { v.change(r); r.bbb.generation = generation; }), generation)]))).digest('hex');

/** The hash generations.lock.json holds: one SHA-256 over the generation's hash in each variant, alone and active. */
const lockHash = (generation: string) => createHash('sha256').update(JSON.stringify(Object.entries(VARIANTS).map(([name, v]) =>
  [name, generationHash(synth((r) => { v.change(r); r.bbb.generation = generation; }), generation)]))).digest('hex');

describe('generation-freeze', () => {
  test.each(Object.keys(lock))('generation %s is unchanged', (generation) => {
    const hash = lockHash(generation);
    const advice = lock[generation].deployed
      ? `${generation} has been deployed: this change would restart its tasks and end the meetings on its hosts. Make it a new generation instead.`
      : `${generation} has never been deployed: if the change is meant, set its sha256 in generations.lock.json to ${hash}.`;
    expect({ generation, hash, advice }).toEqual({ generation, hash: lock[generation].sha256, advice });
  }, 120_000);

  test.each(Object.keys(lock).flatMap((g) => Object.keys(VARIANTS).map((v) => [g, v])))(
    'generation %s (%s) is the same alone, next to another generation and while it drains', (generation, variant) => {
      const { recording, change } = VARIANTS[variant];
      const hashOf = (more: (r: Raw) => void) => generationHash(synth((r) => { change(r); r.bbb.generation = generation; more(r); }), generation);
      const alone = hashOf(() => undefined);
      const nextTo = hashOf((r) => { r.bbb.retiring = [{ generation: neighbour, recording: !recording }]; });
      // Draining beside an active generation that records the other way: its own entry decides, not bbb.recording.
      const draining = hashOf((r) => { r.bbb.generation = neighbour; r.bbb.recording = !recording; r.bbb.retiring = [{ generation, recording }]; });
      expect({ nextTo, draining }).toEqual({ nextTo: alone, draining: alone });
    }, 120_000);

  test.each(Object.keys(lock))('generation %s: a change of another set leaves its hash alone, pointing it at another set changes it', (generation) => {
    const hashWith = (imageLock: ImageLock) => generationHash(synth((r) => { r.bbb.generation = generation; }, imageLock), generation);
    const own = hashWith(withNeighbour());
    // The neighbour's set gets yet another bbb-web; the generation still points at its own set.
    expect(hashWith(withNeighbour({ 'neighbour-set': otherSet(images.generations[generation], 'f') }))).toBe(own);
    expect(hashWith(withNeighbour({}, { [generation]: 'neighbour-set' }))).not.toBe(own);
  }, 120_000);

  // Platform eks (landing E06): the slot objects of the generation's applier call, synthesized with
  // config/valid/eks.json in the preview and its variants; eksSha256 beside the ECS hash, which stays as it was.
  test.each(Object.keys(lock))('platform eks: generation %s is unchanged', (generation) => {
    const hash = eksLockHash(generation);
    const advice = lock[generation].deployed
      ? `${generation} has been deployed: this change would restart its slot pods and end the meetings on them. Make it a new generation instead.`
      : `${generation} has never been deployed: if the change is meant, set its eksSha256 in generations.lock.json to ${hash}.`;
    expect({ generation, hash, advice }).toEqual({ generation, hash: lock[generation].eksSha256, advice });
  }, 120_000);

  test.each(Object.keys(lock).flatMap((g) => Object.keys(EKS_VARIANTS).map((v) => [g, v])))(
    'platform eks: generation %s (%s) is the same alone, next to another generation and while it drains', (generation, variant) => {
      const { recording, change } = EKS_VARIANTS[variant];
      const hashOf = (more: (r: Raw) => void) => eksGenerationHash(synthEks((r) => { change(r); r.bbb.generation = generation; more(r); }), generation);
      const alone = hashOf(() => undefined);
      const nextTo = hashOf((r) => { r.bbb.retiring = [{ generation: neighbour, recording: !recording }]; });
      const draining = hashOf((r) => { r.bbb.generation = neighbour; r.bbb.recording = !recording; r.bbb.retiring = [{ generation, recording }]; });
      expect({ nextTo, draining }).toEqual({ nextTo: alone, draining: alone });
    }, 120_000);

  test.each(Object.keys(lock))('platform eks: generation %s: a change of another set leaves its hash alone, pointing it at another set changes it', (generation) => {
    const hashWith = (imageLock: ImageLock) => eksGenerationHash(synthEks((r) => { r.bbb.generation = generation; }, imageLock), generation);
    const own = hashWith(withNeighbour());
    expect(hashWith(withNeighbour({ 'neighbour-set': otherSet(images.generations[generation], 'f') }))).toBe(own);
    expect(hashWith(withNeighbour({}, { [generation]: 'neighbour-set' }))).not.toBe(own);
  }, 120_000);

  test('platform eks: the hash covers one applier call per generation, its manifests only, and nothing of another generation', () => {
    const template = synthEks((r) => { r.bbb.retiring = [{ generation: neighbour, recording: true }]; });
    const of = (g: string) => eksGenerationResources(template, g);
    expect(of('g1')).toHaveLength(1);
    expect(of(neighbour)).toHaveLength(1);
    expect(Object.keys(of('g1')[0][1].Properties!)).toEqual(['Manifests']);
    expect(of('g1')[0][0]).not.toBe(of(neighbour)[0][0]);
    const absent = `g${Number(neighbour.slice(1)) + 1}`;
    expect(() => eksGenerationHash(template, absent)).toThrow(`the template has no applier call of generation ${absent}`);
  }, 120_000);

  // Landing T15 (E13 verifier mutants L04, L05, L08 and point 2): the lock's record of each generation, held here. A
  // generation that a stage serving users runs (deployed true) never leaves the lock and never goes back to false: its
  // name stays taken, so a later generation cannot reuse it while a stage still runs the old one. Setting deployed true,
  // changing lockedAt or adding a generation changes this table in the same commit.
  // shortcut: the record is a copy in this file, so a commit that changes the lock and the table together passes; a
  // compare with the lock of the newest release tag is the upgrade once a stage that serves users runs a generation.
  const RECORD: Record<string, { deployed: boolean; lockedAt: string }> = {
    g1: { deployed: false, lockedAt: '2026-11-12' },
    g2: { deployed: false, lockedAt: '2026-12-04' },
  };
  test('every generation of the lock has its record: deployed and lockedAt as recorded, none recorded as deployed has left', () => {
    expect(Object.fromEntries(Object.entries(lock).map(([g, e]) => [g, { deployed: e.deployed, lockedAt: e.lockedAt }]))).toEqual(
      Object.fromEntries(Object.entries(RECORD).filter(([g, r]) => r.deployed || g in lock)));
  });

  test('the example config\'s generation is in the lock', () => {
    expect(Object.keys(lock)).toContain(loadConfig('example', CONFIG_DIR).bbb.generation);
  });

  test('the hash covers each slot\'s task definitions, services and launch template user data, and nothing of another generation', () => {
    const template = synth((r) => { r.bbb.retiring = [{ generation: neighbour, recording: true }]; });
    expect(generationResources(template, 'g1').map(([, r]) => r.Type).sort()).toEqual([
      ...Array(3).fill('AWS::EC2::LaunchTemplate'), ...Array(6).fill('AWS::ECS::Service'), ...Array(6).fill('AWS::ECS::TaskDefinition')]);
    for (const [, r] of generationResources(template, 'g1').filter(([, x]) => x.Type === 'AWS::EC2::LaunchTemplate')) {
      expect(Object.keys(r.Properties!.LaunchTemplateData!)).toEqual(['UserData']);
      expect(typeof r.Properties!.LaunchTemplateData!.UserData).toBe('string');
    }
    const ids = (g: string) => generationResources(template, g).map(([id]) => id);
    expect(ids(neighbour)).toHaveLength(15);
    expect(ids('g1').filter((id) => ids(neighbour).includes(id))).toEqual([]);
    const absent = `g${Number(neighbour.slice(1)) + 1}`;
    expect(() => generationHash(template, absent)).toThrow(`the template has no task definition or service of generation ${absent}`);
  });
});
