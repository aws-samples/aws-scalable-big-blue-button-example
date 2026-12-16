import { Annotations, Aws, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { nagAcknowledge } from './checks';
import { collaboraOn, Config, PROJECT_TAG } from './config';
import { CACHE_RULES, CacheRule, cachedImage, cachedRepositories, cachedRepository, directImage, ImageKey, ImageLock, ImageLockError, loadImageLock, lockedImage, lockEntries } from './upstream-image';

/**
 * Images a repository keeps, counted over all tags and untagged images. An image index, its platform
 * manifest and its attestation can count as three; the largest repository (Scalelite, four tags) holds
 * twelve per release, so 30 keeps the running release and the one before it.
 * shortcut: a count, not "still referenced by a task definition"; revisit if a proof run shows an expired image in use.
 */
export const KEEP_IMAGES = 30;

/** The same lifecycle rule for the repositories made here and for those a creation template makes. */
const LIFECYCLE_RULE = { description: `keep the newest ${KEEP_IMAGES} images`, tagStatus: ecr.TagStatus.ANY, maxImageCount: KEEP_IMAGES };
const LIFECYCLE_POLICY = JSON.stringify({
  rules: [{
    rulePriority: 1,
    description: LIFECYCLE_RULE.description,
    selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: KEEP_IMAGES },
    action: { type: 'expire' },
  }],
});

/** The id of the synth warning when the Docker Hub images come straight from Docker Hub. */
export const DOCKER_HUB_DIRECT_WARNING = 'scalable-bigbluebutton:dockerHubDirect';

export interface RegistryStackProps extends StackProps {
  readonly config: Config;
  /** The image lock; images.lock.json and generations.lock.json at repository level unless given (tests). */
  readonly lock?: ImageLock;
}

/**
 * The upstream images in this account: ECR pull-through cache rules for
 * Docker Hub (credentials from a secret the owner creates) and ECR Public (none), one repository per
 * upstream repository of images.lock.json made here up front, and a creation template per rule for a
 * repository the lock does not name. Later stacks take image references and pull rights only from here.
 * The repositories serve every host image set of the lock at once (two versions of an image share
 * one repository), so a generation and the one that drains beside it each pull their own set.
 *
 * Without dockerHubCredentialArn there is no Docker Hub rule, because ECR cannot
 * create one without credentials: the Docker Hub images are pulled anonymously and directly from Docker Hub,
 * by digest, and only the ECR Public rule, its repositories and its creation template remain.
 */
export class RegistryStack extends Stack {
  /** The repositories by name, such as docker-hub/alangecker/bbb-docker-web. */
  readonly repositories: Readonly<Record<string, ecr.Repository>>;
  /** The cache rules this stack makes: ecr-public always, docker-hub only with dockerHubCredentialArn. */
  readonly rules: readonly CacheRule[];
  private readonly lock: ImageLock;

  constructor(scope: Construct, id: string, props: RegistryStackProps) {
    super(scope, id, props);
    const { config } = props;
    this.lock = props.lock ?? loadImageLock();
    this.rules = config.dockerHubCredentialArn ? ['docker-hub', 'ecr-public'] : ['ecr-public'];

    // Encrypted with ECR's AWS managed key (aws/ecr): the images are public upstream images, and the stage key
    // in Data would make Registry depend on Data, which DEPENDS_ON in app.ts does not have.
    const repositories: Record<string, ecr.Repository> = {};
    // Each distinct reference once: a set may share an image with another. Collabora's image only with collabora.enabled
    // (landing S1-04): without it no repository and no count in the warning below.
    const entries = [...new Map(lockEntries(this.lock).filter(({ key }) => key !== 'collabora' || collaboraOn(config)).map(({ entry }) => [entry.ref, entry])).values()];
    for (const repositoryName of cachedRepositories(entries.filter((e) => this.fromCache(e.ref)))) {
      repositories[repositoryName] = new ecr.Repository(this, `Repository-${repositoryName.replace(/\//g, '-')}`, {
        repositoryName,
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        imageScanOnPush: true,
        encryption: ecr.RepositoryEncryption.KMS,
        lifecycleRules: [LIFECYCLE_RULE],
        // cdk destroy removes the repository with its cached images.
        removalPolicy: RemovalPolicy.DESTROY,
        emptyOnDelete: true,
      });
    }
    this.repositories = repositories;

    if (config.dockerHubCredentialArn) {
      new ecr.CfnPullThroughCacheRule(this, 'CacheRule-docker-hub', {
        ecrRepositoryPrefix: 'docker-hub',
        ...CACHE_RULES['docker-hub'],
        // Only the ARN: the owner creates the secret; its value never reaches the repository or a template.
        credentialArn: config.dockerHubCredentialArn,
      });
    } else {
      const direct = entries.filter((e) => !this.fromCache(e.ref)).length;
      Annotations.of(this).addWarningV2(DOCKER_HUB_DIRECT_WARNING,
        `dockerHubCredentialArn is not set: ${direct} of ${entries.length} images are pulled anonymously and directly `
        + 'from Docker Hub (docker.io, pinned by digest), without the ECR pull-through cache. Docker Hub allows anonymous users '
        + '100 pulls per 6 hours per IPv4 address or IPv6 /64 subnet (docs.docker.com/docker-hub/usage); every start of a task '
        + 'or host pulls again. For customer-facing operation, store a Docker Hub access token and set dockerHubCredentialArn '
        + '(cdk/README.md, "Docker Hub credentials").');
    }
    new ecr.CfnPullThroughCacheRule(this, 'CacheRule-ecr-public', { ecrRepositoryPrefix: 'ecr-public', ...CACHE_RULES['ecr-public'] });

    // The safety net for a repository the lock does not name. ECR assumes this role to create it, because the
    // template sets tags and KMS. The template cannot set scan on push; that stays registry-wide, not set here.
    const prefixes = this.rules;
    const templateRole = new iam.Role(this, 'CreationTemplateRole', {
      assumedBy: new iam.ServicePrincipal('ecr.amazonaws.com'),
      description: `${PROJECT_TAG} ${config.stage}: ECR creates pull-through cache repositories with this role`,
      inlinePolicies: {
        create: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            actions: ['ecr:CreateRepository', 'ecr:TagResource'],
            resources: prefixes.map((p) => this.formatArn({ service: 'ecr', resource: 'repository', resourceName: `${p}/*` })),
          })],
        }),
      },
    });
    for (const p of prefixes) {
      nagAcknowledge(templateRole, `AwsSolutions-IAM5[Resource::arn:aws:ecr:${this.region}:${this.account}:repository/${p}/*]`,
        'A creation template makes repositories whose names are not known in advance; the resource is limited to one pull-through cache prefix.');
    }
    const tags = [
      { key: 'project', value: PROJECT_TAG },
      { key: 'stage', value: config.stage },
      { key: 'owner', value: config.tags.owner },
    ];
    for (const prefix of prefixes) {
      new ecr.CfnRepositoryCreationTemplate(this, `CreationTemplate-${prefix}`, {
        prefix,
        appliedFor: ['PULL_THROUGH_CACHE'],
        description: `${PROJECT_TAG} ${config.stage}: ${prefix} repositories that images.lock.json does not name`,
        imageTagMutability: 'IMMUTABLE',
        encryptionConfiguration: { encryptionType: 'KMS' },
        lifecyclePolicy: LIFECYCLE_POLICY,
        resourceTags: tags,
        customRoleArn: templateRole.roleArn,
      });
    }
  }

  /** The host image set a generation runs (generations.lock.json, field images). */
  imageSet(generation: string): string {
    if (!Object.hasOwn(this.lock.generations, generation)) throw new ImageLockError(`generation ${generation} is not in generations.lock.json, so it has no image set`);
    return this.lock.generations[generation];
  }

  /** True when a lock reference is served by a cache rule of this stack, false when straight from Docker Hub. */
  private fromCache(ref: string): boolean {
    return this.rules.includes(cachedRepository(ref).rule);
  }

  /**
   * The reference of an image, by digest; the only image source for the later stacks. In-account through the
   * cache, or docker.io/<name>:<tag>@sha256:<digest> for a Docker Hub image without dockerHubCredentialArn.
   * `set`: the host image set, required for an image of the slot hosts and refused for any other.
   */
  image(key: ImageKey, set?: string): string {
    const { ref } = lockedImage(this.lock, key, set);
    return this.fromCache(ref) ? cachedImage(ref, this.account, this.region, Aws.URL_SUFFIX) : directImage(ref);
  }

  /**
   * Lets `grantee` (a task execution or instance role) pull the images of `keys` and nothing else; built from
   * names, so the grantee's stack imports nothing from this one. ecr:GetAuthorizationToken has no resource-level
   * permission, so the grantee's stack acknowledges AwsSolutions-IAM5 for it when the grant has statements.
   * Images straight from Docker Hub need no ECR right; when all of `keys` are such, the grant is empty.
   * `set`: the host image set when `keys` are images of the slot hosts (as for image()).
   */
  grantPull(grantee: iam.IGrantable, keys: readonly ImageKey[], set?: string): iam.Grant {
    if (keys.length === 0) throw new Error('grantPull needs at least one image key');
    const refs = keys.map((k) => lockedImage(this.lock, k, set).ref);
    const fromEcr = refs.filter((ref) => this.fromCache(ref));
    if (fromEcr.length === 0) return iam.Grant.drop(grantee, 'the images come straight from Docker Hub');
    const names = [...new Set(fromEcr.map((ref) => cachedRepository(ref).repositoryName))].sort();
    const repositoryArns = names.map((n) => `arn:${Aws.PARTITION}:ecr:${this.region}:${this.account}:repository/${n}`);
    // BatchImportUpstreamImage: the first pull of a digest imports it from upstream into the existing repository.
    return iam.Grant.addToPrincipal({
      grantee,
      actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchImportUpstreamImage'],
      resourceArns: repositoryArns,
    }).combine(iam.Grant.addToPrincipal({ grantee, actions: ['ecr:GetAuthorizationToken'], resourceArns: ['*'] }));
  }
}
