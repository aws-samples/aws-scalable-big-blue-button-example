import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig, parseConfig, recordingAnywhere, recordingServices } from '../lib/config';
import { loadImageLock } from '../lib/upstream-image';

/** The recording parts outside the hosts stay while ANY deployed generation records, the active one
 *  (bbb.recording) or the one that drains (bbb.retiring[0].recording): Scalelite's RECORDING_DISABLED (Frontend), the
 *  retention run with its probe, schedule and alarms and the recording files function (Scaler), its security group
 *  (Network) and its access point (Data). Each generation's own tasks keep their own value (Media).
 *  owner-order: 2026-11-15 (recording follows every active generation)
 *  Those parts follow recordingServices, recordingAnywhere or not bbb.recordingsDeleted, so they stay
 *  after recording is off everywhere until the operator confirms that nothing is stored. Each pair with
 *  bbb.recordingsDeleted absent, false and true; with a retiring entry that gives all eight of (active, retiring,
 *  deleted). owner-order: 2026-11-15 */

type Resource = { Type: string; Properties: any };
const BASE_LOCK = loadImageLock();
/** g2 runs g1's host image set here: these tests are about recording, not images. */
const IMAGE_LOCK = { ...BASE_LOCK, generations: { ...BASE_LOCK.generations, g2: BASE_LOCK.generations.g1 } };

/** (active bbb.recording, the retiring entry's recording or none) and what recordingAnywhere must say. */
const PAIRS: [boolean, boolean | undefined, boolean][] = [
  [true, undefined, true],
  [false, undefined, false],
  [false, true, true],
  [true, false, true],
  [true, true, true],
  [false, false, false],
];
/** Each pair with bbb.recordingsDeleted absent, false and true; the parts exist unless no generation records and it is true. */
const CASES: [boolean, boolean | undefined, boolean | undefined, boolean, boolean][] = PAIRS.flatMap(([active, retiring, anywhere]) =>
  ([undefined, false, true] as const).map((deleted): [boolean, boolean | undefined, boolean | undefined, boolean, boolean] => [active, retiring, deleted, anywhere, anywhere || deleted !== true]));

function build(active: boolean, retiring: boolean | undefined, deleted: boolean | undefined) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  raw.bbb.recording = active;
  delete raw.bbb.recordingsDeleted;
  if (deleted !== undefined) raw.bbb.recordingsDeleted = deleted;
  if (retiring !== undefined) Object.assign(raw.bbb, { generation: 'g2', retiring: [{ generation: 'g1', recording: retiring }] });
  const config = parseConfig(stage, raw, ['g1', 'g2']);
  const stacks = buildApp(new App({ context: require('../cdk.json').context }), config, { imageLock: IMAGE_LOCK });
  const resources = (layer: keyof typeof stacks): Resource[] => Object.values(Template.fromStack(stacks[layer]).toJSON().Resources);
  return { config, resources };
}

const of = (rs: Resource[], type: string) => rs.filter((r) => r.Type === type);
const generationOf = (r: Resource) => r.Properties.Tags?.find((t: any) => t.Key === 'bbb:generation')?.Value;

describe.each(CASES)('recording: active %s, retiring %s, recordingsDeleted %s', (active, retiring, deleted, anywhere, expected) => {
  const { config, resources } = build(active, retiring, deleted);

  test(`recordingAnywhere is ${anywhere}, recordingServices ${expected}`, () => {
    expect([recordingAnywhere(config.bbb), recordingServices(config.bbb)]).toEqual([anywhere, expected]);
  });

  test('Frontend: Scalelite\'s RECORDING_DISABLED in every container that has it', () => {
    const values = of(resources('Frontend'), 'AWS::ECS::TaskDefinition').flatMap((d) => d.Properties.ContainerDefinitions)
      .flatMap((c: any) => (c.Environment ?? []).filter((e: any) => e.Name === 'RECORDING_DISABLED').map((e: any) => e.Value));
    expect(values.length).toBeGreaterThan(0);
    expect([...new Set(values)]).toEqual([String(!expected)]);
  });

  test('Scaler: the retention run, its probe and the recording files function, their schedule and alarms', () => {
    const rs = resources('Scaler');
    const handlers = of(rs, 'AWS::Lambda::Function').map((f) => f.Properties.Handler).sort();
    expect(handlers).toEqual(expected ? ['index.probe', 'index.probe', 'index.recordingFiles', 'index.retention', 'index.scaler'] : ['index.probe', 'index.scaler']);
    expect(of(rs, 'AWS::Scheduler::Schedule')).toHaveLength(expected ? 2 : 1);
    expect(of(rs, 'AWS::CloudWatch::Alarm').map((a) => a.Properties.AlarmName).filter((n: string) => /retention/.test(n)).sort())
      .toEqual(expected ? ['bbb-example-scaler-retention-errors', 'bbb-example-scaler-retention-missing'] : []);
  });

  test('Network and Data: the recording files group and the access point /recordings/unpublished', () => {
    const groups = of(resources('Network'), 'AWS::EC2::SecurityGroup').map((g) => g.Properties.GroupDescription);
    expect(groups.filter((d: string) => /^Recording files function/.test(d))).toHaveLength(expected ? 1 : 0);
    const paths = of(resources('Data'), 'AWS::EFS::AccessPoint').map((a) => a.Properties.RootDirectory.Path);
    expect(paths.includes('/recordings/unpublished')).toBe(expected);
  });

  test('Media: each generation\'s tasks follow its own value, not recordingAnywhere or recordingServices', () => {
    const own: Record<string, boolean> = retiring === undefined ? { g1: active } : { g2: active, g1: retiring };
    const tasks = of(resources('Media'), 'AWS::ECS::TaskDefinition').filter((d) => generationOf(d) !== undefined);
    for (const [generation, records] of Object.entries(own)) {
      const mine = tasks.filter((d) => generationOf(d) === generation);
      expect(mine.length).toBeGreaterThan(0);
      expect([generation, mine.some((d) => d.Properties.ContainerDefinitions.some((c: any) => c.Name === 'recordings'))]).toEqual([generation, records]);
      const enabled = mine.flatMap((d) => d.Properties.ContainerDefinitions).flatMap((c: any) => (c.Environment ?? []).filter((e: any) => e.Name === 'ENABLE_RECORDING').map((e: any) => e.Value));
      expect([generation, [...new Set(enabled)]]).toEqual([generation, [String(records)]]);
    }
    expect([...new Set(tasks.map(generationOf))].sort()).toEqual(Object.keys(own).sort());
  });
});
