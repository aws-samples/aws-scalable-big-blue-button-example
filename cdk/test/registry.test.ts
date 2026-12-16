import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { buildApp } from '../lib/app';
import { nagAcknowledge } from '../lib/checks';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { DOCKER_HUB_DIRECT_WARNING, KEEP_IMAGES, RegistryStack } from '../lib/registry-stack';
import { cachedRepositories, cachedRepository, IMAGE_KEYS, ImageKey, ImageLock, isHostImageKey, loadImageLock, lockedImage, lockEntries, parseRef, REPO_ROOT } from '../lib/upstream-image';

/** The Registry stack, asserted on the synthesized template. */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
const config = loadConfig('example', CONFIG_DIR);
const lock = loadImageLock();
/** The host image set of the example's generation. */
const SET = lock.generations[config.bbb.generation];
// The example's images: Collabora's only with collabora.enabled (landing S1-04, cdk/test/collabora.test.ts).
const all = lockEntries(lock).filter((e) => e.key !== 'collabora');
const KEYS = IMAGE_KEYS.filter((k) => k !== 'collabora');
/** The set a key is taken from here: SET for an image of the slot hosts, none for the others. */
const setOf = (key: ImageKey) => (isHostImageKey(key) ? SET : undefined);
const refOf = (key: ImageKey) => lockedImage(lock, key, setOf(key)).ref;
const DIGEST = 'sha256:' + 'ab'.repeat(32);

function build() {
  const stacks = buildApp(newApp(), config);
  const registry = stacks.Registry as RegistryStack;
  return { stacks, registry, t: Template.fromStack(registry) };
}
const { registry, t } = build();
type Resources = Record<string, { Type: string; Properties: any; DeletionPolicy?: string; UpdateReplacePolicy?: string }>;
const resources = (tpl: Template): Resources => tpl.toJSON().Resources;
const ofType = (tpl: Template, type: string) => Object.values(resources(tpl)).filter((r) => r.Type === type);
const repos = ofType(t, 'AWS::ECR::Repository');
const rules = ofType(t, 'AWS::ECR::PullThroughCacheRule');
const templates = ofType(t, 'AWS::ECR::RepositoryCreationTemplate');

/** A CloudFormation string value as text: Fn::Join joined, a Ref as ${Name}. */
const text = (v: any): string => (typeof v === 'string' ? v : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : `\${${v.Ref}}`);
const imageText = (key: ImageKey, set = setOf(key)): string => text(Stack.of(registry).resolve(registry.image(key, set)));

describe('registry: repositories', () => {
  test('one repository per upstream repository of images.lock.json, and no other', () => {
    const names = repos.map((r) => r.Properties.RepositoryName).sort();
    expect(names).toEqual(cachedRepositories(all.map((e) => e.entry)));
    expect(new Set(names).size).toBe(names.length);
    // Every lock entry has its repository; the four Scalelite tags share one.
    for (const key of KEYS) expect(names).toContain(cachedRepository(refOf(key)).repositoryName);
    expect(names.filter((n) => n.endsWith('/scalelite'))).toEqual(['docker-hub/blindsidenetwks/scalelite']);
    expect(names.length).toBe(KEYS.length - 3);
  });

  test('immutable tags, scan on push, KMS, lifecycle rule, emptied and deleted with the stack', () => {
    for (const r of repos) {
      expect(r.Properties.ImageTagMutability).toBe('IMMUTABLE');
      expect(r.Properties.ImageScanningConfiguration).toEqual({ ScanOnPush: true });
      expect(r.Properties.EncryptionConfiguration).toEqual({ EncryptionType: 'KMS' });
      expect(JSON.parse(r.Properties.LifecyclePolicy.LifecyclePolicyText).rules).toEqual([expect.objectContaining({
        selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: KEEP_IMAGES }, action: { type: 'expire' },
      })]);
      expect(r.Properties.EmptyOnDelete).toBe(true);
      expect([r.DeletionPolicy, r.UpdateReplacePolicy]).toEqual(['Delete', 'Delete']);
      expect(r.Properties.RepositoryPolicyText).toBeUndefined();
    }
  });

  test('every repository lies under a cache rule prefix: Docker Official Images under ecr-public, the rest under docker-hub', () => {
    const prefixes = rules.map((r) => r.Properties.EcrRepositoryPrefix);
    for (const r of repos) expect(prefixes).toContain(r.Properties.RepositoryName.split('/')[0]);
    expect(cachedRepository(refOf('postgres')).repositoryName).toBe('ecr-public/docker/library/postgres');
    expect(cachedRepository(refOf('redis')).repositoryName).toBe('docker-hub/valkey/valkey');
    expect(cachedRepository(refOf('bbb-web')).repositoryName).toBe('docker-hub/alangecker/bbb-docker-web');
  });

  const repositoriesOf = (l: ImageLock) => ofType(Template.fromStack(new RegistryStack(newApp(), 'R', { env: { account: config.account, region: config.region }, config, lock: l })),
    'AWS::ECR::Repository').map((r) => r.Properties.RepositoryName);
  const base = cachedRepositories(all.map((e) => e.entry));

  test('a new lock entry adds its repository; a new tag of a known image adds none', () => {
    const count = (extra: Record<string, string>) => repositoriesOf({
      ...lock, images: { ...lock.images, ...Object.fromEntries(Object.entries(extra).map(([k, ref]) => [k, { ...lock.images.greenlight, ref }])) },
    } as ImageLock);
    expect(count({ 'new-image': `example/new-image:1.0@${DIGEST}` })).toEqual([...base, 'docker-hub/example/new-image'].sort());
    expect(count({ 'new-tag': `blindsidenetwks/scalelite:v1.8.8-api@${DIGEST}` })).toHaveLength(base.length);
  });

  // A second host image set (a new BigBlueButton version for g2) next to the one of g1.
  const setB = { ...lock.sets[SET], images: { ...lock.sets[SET].images,
    'bbb-web': { ...lock.sets[SET].images['bbb-web'], ref: `alangecker/bbb-docker-web:v4.0.3@${DIGEST}` },
    postgres: { ...lock.sets[SET].images.postgres, ref: `postgres:17-alpine@${DIGEST}` },
    alpine: { ...lock.sets[SET].images.alpine, ref: `example/other-alpine:1.0@${DIGEST}` } } };
  const lockAB: ImageLock = { ...lock, sets: { ...lock.sets, 'bbb-test': setB }, generations: { ...lock.generations, g2: 'bbb-test' } };

  test('two host image sets: the repositories of both, each once; a new version of an image shares its repository', () => {
    expect(repositoriesOf(lockAB)).toEqual([...base, 'docker-hub/example/other-alpine'].sort());
  });

  test('two host image sets: image() and grantPull() take each from its own set', () => {
    const reg = buildApp(newApp(), config, { imageLock: lockAB }).Registry as RegistryStack;
    const resolved = (key: ImageKey, set: string) => text(Stack.of(reg).resolve(reg.image(key, set)));
    expect(resolved('bbb-web', 'bbb-test')).toMatch(new RegExp(`/docker-hub/alangecker/bbb-docker-web@${DIGEST}$`));
    expect(resolved('bbb-web', SET)).toBe(imageText('bbb-web'));
    expect(resolved('postgres', 'bbb-test')).toMatch(new RegExp(`/ecr-public/docker/library/postgres@${DIGEST}$`));
    expect([reg.imageSet('g1'), reg.imageSet('g2')]).toEqual([SET, 'bbb-test']);
    expect(() => reg.imageSet('g9')).toThrow('generation g9 is not in generations.lock.json, so it has no image set');
    const consumer = new Stack(reg.node.root as App, 'Consumer', { env: { account: config.account, region: config.region } });
    const role = new iam.Role(consumer, 'Role', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    const pulled = (set: string) => text(consumer.resolve(reg.grantPull(role, ['alpine'], set).principalStatements[0].toStatementJson()).Resource);
    expect([pulled(SET), pulled('bbb-test')].map((arn) => arn.split('repository/')[1])).toEqual(['ecr-public/docker/library/alpine', 'docker-hub/example/other-alpine']);
  });
});

describe('registry: cache rules and creation templates', () => {
  test('two rules: docker-hub with the configured secret ARN, ecr-public without credentials', () => {
    expect(rules.map((r) => r.Properties).sort((a, b) => a.EcrRepositoryPrefix.localeCompare(b.EcrRepositoryPrefix))).toEqual([
      { EcrRepositoryPrefix: 'docker-hub', UpstreamRegistry: 'docker-hub', UpstreamRegistryUrl: 'registry-1.docker.io', CredentialArn: config.dockerHubCredentialArn },
      { EcrRepositoryPrefix: 'ecr-public', UpstreamRegistry: 'ecr-public', UpstreamRegistryUrl: 'public.ecr.aws' },
    ]);
    expect(config.dockerHubCredentialArn).toMatch(/:secret:ecr-pullthroughcache\//);
  });

  test('no secret value in the template: no secret resource, no generated or resolved value', () => {
    const json = JSON.stringify(t.toJSON());
    expect(ofType(t, 'AWS::SecretsManager::Secret')).toHaveLength(0);
    for (const word of ['SecretString', 'GenerateSecretString', '{{resolve:', 'accessToken', 'password']) expect(json).not.toContain(word);
    // The ARN appears once, as the rule's CredentialArn; the template has no outputs.
    expect(json.split(config.dockerHubCredentialArn!)).toHaveLength(2);
    expect(t.toJSON().Outputs).toBeUndefined();
  });

  test('a creation template per rule prefix, with the settings of the repositories', () => {
    expect(templates.map((x) => x.Properties.Prefix).sort()).toEqual(rules.map((r) => r.Properties.EcrRepositoryPrefix).sort());
    const lifecycle = repos[0].Properties.LifecyclePolicy.LifecyclePolicyText;
    for (const { Properties: p } of templates) {
      expect(p.AppliedFor).toEqual(['PULL_THROUGH_CACHE']);
      expect(p.ImageTagMutability).toBe('IMMUTABLE');
      expect(p.EncryptionConfiguration).toEqual({ EncryptionType: 'KMS' });
      expect(p.LifecyclePolicy).toBe(lifecycle);
      expect(p.RepositoryPolicy).toBeUndefined();
      expect(p.ResourceTags).toEqual([{ Key: 'project', Value: 'scalable-bigbluebutton' }, { Key: 'stage', Value: 'example' }, { Key: 'owner', Value: 'example-team' }]);
      expect(p.CustomRoleArn['Fn::GetAtt'][1]).toBe('Arn');
    }
  });

  test('the creation role: assumed by ECR only, may create and tag repositories under the two prefixes only', () => {
    const [role] = ofType(t, 'AWS::IAM::Role');
    expect(ofType(t, 'AWS::IAM::Role')).toHaveLength(1);
    expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'ecr.amazonaws.com' } }]);
    expect(role.Properties.ManagedPolicyArns).toBeUndefined();
    const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
    expect(statements).toEqual([{
      Effect: 'Allow', Action: ['ecr:CreateRepository', 'ecr:TagResource'],
      Resource: ['arn:aws:ecr:eu-central-1:123456789012:repository/docker-hub/*', 'arn:aws:ecr:eu-central-1:123456789012:repository/ecr-public/*'],
    }]);
  });

  test('tags on every resource that takes them', () => {
    for (const r of [...repos, ...ofType(t, 'AWS::IAM::Role')]) {
      expect(Object.fromEntries(r.Properties.Tags.map((x: any) => [x.Key, x.Value]))).toEqual({ project: 'scalable-bigbluebutton', stage: 'example', owner: 'example-team' });
    }
  });

  test('Registry depends on Network only and imports nothing', () => {
    expect(registry.dependencies.map((s) => s.stackName)).toEqual(['Bbb-example-Network']);
    expect(JSON.stringify(t.toJSON())).not.toContain('Fn::ImportValue');
  });
});

describe('registry: image references and pull rights', () => {
  test('parseRef splits a lock reference and rejects other forms', () => {
    expect(parseRef(`blindsidenetwks/scalelite:v1.8.7-api@${DIGEST}`)).toEqual({ name: 'blindsidenetwks/scalelite', tag: 'v1.8.7-api', digest: DIGEST });
    expect(() => parseRef('redis:8.10-alpine')).toThrow(/not name:tag@sha256/);
  });

  test('every lock key maps to its in-account repository by the digest of the lock', () => {
    for (const { key, set, entry } of all) {
      const { repositoryName } = cachedRepository(entry.ref);
      expect(imageText(key, set)).toBe(`123456789012.dkr.ecr.eu-central-1.\${AWS::URLSuffix}/${repositoryName}@${parseRef(entry.ref).digest}`);
    }
    expect(() => registry.image('nosuch' as ImageKey)).toThrow(/unknown upstream image "nosuch"/);
    expect(() => registry.image('bbb-web')).toThrow('bbb-web is an image of the slot hosts: name its image set');
    expect(() => registry.image('bbb-web', 'nosuch')).toThrow(/unknown image set "nosuch"/);
    expect(() => registry.image('greenlight', SET)).toThrow(/greenlight is no image of the slot hosts/);
  });

  test('licence rule 4 accepts every in-account reference and refuses a digest outside the lock', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-rule4-'));
    try {
      const check = (images: string[]) => {
        const file = path.join(dir, 'taskdef.json');
        fs.writeFileSync(file, JSON.stringify({ containerDefinitions: images.map((image, i) => ({ name: `c${i}`, image })) }));
        try {
          execFileSync(process.execPath, ['tools/licence-check.mjs', '--upstream-dir', fs.mkdtempSync(path.join(dir, 'up-')), file], { cwd: REPO_ROOT, stdio: 'pipe', encoding: 'utf8' });
          return '';
        } catch (e) {
          return String((e as { stdout: string }).stdout);
        }
      };
      expect(check(all.map(({ key, set }) => imageText(key, set)))).toBe('');
      expect(check([imageText('bbb-web').replace(/@sha256:.*/, `@${DIGEST}`)])).toMatch(/rule 4: image .* has a digest that is not in images.lock.json/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('grantPull: pull and import on the repositories of the named images only, the token on *', () => {
    const fresh = buildApp(newApp(), config).Registry as RegistryStack;
    const consumer = new Stack(fresh.node.root as App, 'Consumer', { env: { account: config.account, region: config.region } });
    const role = new iam.Role(consumer, 'Role', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    fresh.grantPull(role, ['scalelite-api', 'scalelite-poller']);
    fresh.grantPull(role, ['postgres'], SET);
    // As the JSDoc of grantPull asks of each consumer; without it cdk-nag stops the synth here.
    nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]', 'ecr:GetAuthorizationToken has no resource-level permission.');
    const c = Template.fromStack(consumer);
    const statements = ofType(c, 'AWS::IAM::Policy').flatMap((p) => p.Properties.PolicyDocument.Statement);
    const arn = (name: string) => ({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:ecr:eu-central-1:123456789012:repository/${name}`]] });
    expect(statements).toEqual([
      { Effect: 'Allow', Action: ['ecr:BatchGetImage', 'ecr:BatchImportUpstreamImage', 'ecr:GetDownloadUrlForLayer'], Resource: [arn('docker-hub/blindsidenetwks/scalelite'), arn('ecr-public/docker/library/postgres')] },
      { Effect: 'Allow', Action: 'ecr:GetAuthorizationToken', Resource: '*' },
    ]);
    expect(JSON.stringify(c.toJSON())).not.toMatch(/Fn::ImportValue|CreateRepository/);
    expect(() => registry.grantPull(role, [])).toThrow(/at least one image key/);
  });
});

/** Without dockerHubCredentialArn the Docker Hub images come straight from Docker Hub. */
describe('registry without a Docker Hub credential (direct from Docker Hub)', () => {
  const { stage: _stage, dockerHubCredentialArn: _arn, ...raw } = config;
  const direct = parseConfig('example', raw);
  const app = newApp();
  const stacks = buildApp(app, direct);
  const reg = stacks.Registry as RegistryStack;
  // Annotations.fromStack synthesizes again; read them before the templates, in one synth of this app.
  const warnings = Annotations.fromStack(reg).findWarning('*', Match.anyValue());
  const rt = Template.fromStack(reg);
  const frontendTemplate = Template.fromStack(stacks.Frontend);
  const mediaTemplate = Template.fromStack(stacks.Media);
  const json = JSON.stringify(rt.toJSON());
  const isDockerHub = (key: ImageKey) => cachedRepository(refOf(key)).rule === 'docker-hub';
  const hubKeys = KEYS.filter(isDockerHub);
  const publicKeys = KEYS.filter((k) => !isDockerHub(k));
  const statementsOf = (tpl: Template) => [...ofType(tpl, 'AWS::IAM::Policy').flatMap((p) => p.Properties.PolicyDocument.Statement),
    ...ofType(tpl, 'AWS::IAM::Role').flatMap((r) => (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement))];

  test('the lock has images of both kinds, so both paths are exercised', () => {
    expect(hubKeys.length).toBeGreaterThan(0);
    expect(publicKeys).toEqual(['postgres', 'alpine']);
  });

  test('only the ecr-public rule, its creation template and its repositories; nothing for Docker Hub', () => {
    expect(ofType(rt, 'AWS::ECR::PullThroughCacheRule').map((r) => r.Properties)).toEqual([
      { EcrRepositoryPrefix: 'ecr-public', UpstreamRegistry: 'ecr-public', UpstreamRegistryUrl: 'public.ecr.aws' },
    ]);
    expect(ofType(rt, 'AWS::ECR::RepositoryCreationTemplate').map((x) => x.Properties.Prefix)).toEqual(['ecr-public']);
    const names = ofType(rt, 'AWS::ECR::Repository').map((r) => r.Properties.RepositoryName).sort();
    expect(names).toEqual(publicKeys.map((k) => cachedRepository(refOf(k)).repositoryName).sort());
    expect(Object.keys(reg.repositories).sort()).toEqual(names);
    expect(reg.rules).toEqual(['ecr-public']);
    expect(json).not.toMatch(/docker-hub|CredentialArn|secretsmanager|registry-1\.docker\.io/);
    expect(statementsOf(rt)).toEqual([{
      Effect: 'Allow', Action: ['ecr:CreateRepository', 'ecr:TagResource'],
      Resource: 'arn:aws:ecr:eu-central-1:123456789012:repository/ecr-public/*',
    }]);
  });

  test('image(): docker.io/<name>:<tag>@<digest> of the lock for Docker Hub, in-account for ECR Public', () => {
    const resolved = (key: ImageKey) => text(Stack.of(reg).resolve(reg.image(key, setOf(key))));
    for (const key of hubKeys) expect(resolved(key)).toBe(`docker.io/${refOf(key)}`);
    for (const key of publicKeys) {
      const { name, digest } = parseRef(refOf(key));
      expect(resolved(key)).toBe(`123456789012.dkr.ecr.eu-central-1.\${AWS::URLSuffix}/ecr-public/docker/library/${name}@${digest}`);
    }
  });

  test('grantPull: ECR rights only on repositories that exist, none at all for Docker Hub images', () => {
    const fresh = buildApp(newApp(), direct).Registry as RegistryStack;
    const consumer = new Stack(fresh.node.root as App, 'Consumer', { env: { account: config.account, region: config.region } });
    const mixed = new iam.Role(consumer, 'Mixed', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    const hubOnly = new iam.Role(consumer, 'HubOnly', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    expect(fresh.grantPull(mixed, ['scalelite-api']).principalStatements).toEqual([]);
    expect(fresh.grantPull(mixed, ['postgres'], SET).principalStatements).toHaveLength(2);
    expect(fresh.grantPull(hubOnly, ['greenlight', 'scalelite-api']).principalStatements).toEqual([]);
    nagAcknowledge(mixed, 'AwsSolutions-IAM5[Resource::*]', 'ecr:GetAuthorizationToken has no resource-level permission.');
    const policies = ofType(Template.fromStack(consumer), 'AWS::IAM::Policy');
    expect(policies).toHaveLength(1);
    expect(JSON.stringify(policies[0].Properties.Roles)).toContain('Mixed');
    expect(policies[0].Properties.PolicyDocument.Statement[0].Resource)
      .toEqual({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ecr:eu-central-1:123456789012:repository/ecr-public/docker/library/postgres']] });
  });

  test('execution roles: Frontend (Docker Hub images only) has no ECR right, Media only on the ECR Public repositories', () => {
    expect(JSON.stringify(statementsOf(frontendTemplate))).not.toMatch(/"ecr:/);
    const media = statementsOf(mediaTemplate).filter((st) => [st.Action].flat().some((a: string) => a.startsWith('ecr:')));
    expect(media.length).toBeGreaterThan(0);
    for (const st of media) {
      for (const r of [st.Resource].flat()) expect(text(r)).toMatch(/^\*$|:repository\/ecr-public\/docker\/library\/(postgres|alpine)$/);
    }
    for (const tpl of [frontendTemplate, mediaTemplate]) expect(JSON.stringify(tpl.toJSON())).not.toContain('repository/docker-hub');
  });

  test('a synth warning names the anonymous rate limit and the token; none with a credential', () => {
    expect(warnings).toHaveLength(1);
    const message = String(warnings[0].entry.data);
    expect(message).toContain(`${hubKeys.length} of ${KEYS.length} images are pulled anonymously and directly from Docker Hub`);
    expect(message).toContain('100 pulls per 6 hours per IPv4 address or IPv6 /64 subnet');
    expect(message).toMatch(/customer-facing operation, store a Docker Hub access token and set dockerHubCredentialArn/);
    expect(message).toContain(`[ack: ${DOCKER_HUB_DIRECT_WARNING}]`);
    expect(Annotations.fromStack(buildApp(newApp(), config).Registry).findWarning('*', Match.anyValue())).toEqual([]);
  });

  test('the whole app synthesizes (cdk-nag clean) and licence rule 4 accepts its references; a changed tag fails', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-direct-'));
    try {
      const out = new App({ context: require('../cdk.json').context, analyticsReporting: true, outdir: path.join(dir, 'out') });
      buildApp(out, direct);
      const files = out.synth().stacks.map((st) => path.join(dir, 'out', st.templateFile));
      expect(files.map((f) => fs.readFileSync(f, 'utf8')).join('\n')).toContain(`"docker.io/${lock.images.greenlight.ref}"`);
      const check = (extra: string[]) => {
        try {
          execFileSync(process.execPath, ['tools/licence-check.mjs', '--upstream-dir', fs.mkdtempSync(path.join(dir, 'up-')), ...files, ...extra], { cwd: REPO_ROOT, stdio: 'pipe', encoding: 'utf8' });
          return '';
        } catch (e) {
          return String((e as { stdout: string }).stdout);
        }
      };
      expect(check([])).toBe('');
      const mutant = path.join(dir, 'mutant.json');
      fs.writeFileSync(mutant, JSON.stringify({ containerDefinitions: [{ name: 'c', image: `docker.io/${lock.images.greenlight.ref.replace(':v3.9.1@', ':v3.9.0@')}` }] }));
      expect(check([mutant])).toMatch(/rule 4: image docker\.io\/bigbluebutton\/greenlight:v3\.9\.0@sha256:\w+ uses the digest of .* under another name or tag/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
