#!/usr/bin/env node
// Layer parity: the CDK stacks Network, Data,
// Registry, Cluster, Frontend, Media and Scaler and the Terraform modules network, data, registry, cluster, frontend,
// media and scaler build the same resources with the same security and naming properties from the same configuration.
// Seven variants: config/example.json (all seven layers), config/valid/no-docker-arn.json (Registry only: without
// dockerHubCredentialArn), config/valid/retiring-higher.json (Cluster and Media,
// two generations), config/valid/recordings-deleted.json (Scaler without its recording parts, retainData) and
// config/valid/host-metrics.json (Media with the CloudWatch agent on the hosts); config/valid/recording-offhost.json
// (Network, Data, Media and Scaler with the recording worker, its queues, functions, groups and alarm, landing S1-06c);
// config/valid/collabora.json (Network, Data and Media with the office conversion, landing S1-04);
// config/valid/eks.json in the preview of platform eks (Network, Data and Cluster: the EKS cluster, access entries,
// add-ons, cluster role and key statements, control plane group; landing E02).
//
//   node tools/parity-check.mjs [--keep] [--facts] [--plan-out <dir>]
//                                                    (after `cdk synth -c config=example` and `npm ci` in cdk/;
//                                                     terraform 1.17 on PATH or in $TERRAFORM)
//
// Both sides are reduced to one list of facts in the same words, and the lists must be equal:
// - CDK: the synthesized templates cdk/cdk.out/Bbb-example-{Network,Data,Registry,Cluster,Media}.template.json; references (Ref,
//   Fn::GetAtt, Fn::ImportValue) are resolved to the resource they name. The Registry stack is also built in this
//   process (cdk/lib/registry-stack.ts, as cdk/lib/app.ts builds it) for what no template holds: the image reference
//   and pull grant of every image key (RegistryStack.image(), .grantPull()) and the synth warning; and for the variant
//   without a credential, which has no cdk.out. The in-process example must give the facts of cdk.out's template.
// - Terraform, in a copy of terraform/ (the tree is never written): (1) `terraform test` with the mock AWS provider of
//   terraform/tests/mocks applies the root module and prints its state (-verbose); every id there is a mock value, so a
//   reference resolves to exactly one resource. (2) A plan with the real AWS provider and no credentials, its endpoint
//   at 127.0.0.1:9 and every account lookup skipped: the tags the provider adds (default_tags) and the proof that the
//   plan calls no AWS API (any call would fail). (3) The write-only values (secret_string_wo, auth_token_wo) and the
//   ephemeral blocks that feed them, which neither plan nor state contain, are read from the HCL of terraform/modules/data
//   in a fixed form. shortcut: that reader knows only the forms used there; extend it with the next write-only value.
//   The registry facts come from the plan (all its values are built from the configuration) and from its configuration
//   for references; the image references and pull rights from the module's outputs, which the copy prints.
//   Cluster, Frontend and Media: settings from the plan, references from the mock state; the test file gives every role,
//   log group, load balancer, listener, target group, launch template and certificate an id or ARN of its own in the
//   form the provider checks, and each deploy helper call a result of its own (mockOverrides); the user data is
//   compared as the SHA-256 of the cloud-config it unpacks to. Frontend resources are named fe:<CDK logical id without
//   its hash> on both sides (TF_FRONTEND_NAMES), Scaler resources sc:<id> (TF_SCALER_NAMES). A function's
//   environment value that is a JSON object is compared parsed (key order aside: jsonencode sorts the keys, the CDK app
//   keeps the order of the configuration; the handlers parse it).
// A fact that only one side can have is listed in KNOWN with its reason; an entry no longer met is reported as stale.
// The facts come from the assertions of cdk/test/network-data.test.ts, registry.test.ts, app.test.ts (Cluster) and
// turn.test.ts and frontend.test.ts.
// Output: one line per difference on stdout, a summary on stderr. Exit: 0 parity, 1 difference, 2 could not run.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { guardOrderProblems } from './guard-order.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TERRAFORM = process.env.TERRAFORM || 'terraform';
const run = promisify(execFile);
/** The configurations compared, and the layers compared for each. */
const VARIANTS = [
  { name: 'example', dir: 'config', layers: ['network', 'data', 'registry', 'cluster', 'frontend', 'media', 'scaler'], cdkOut: true },
  { name: 'no-docker-arn', dir: 'config/valid', layers: ['registry'], cdkOut: false },
  // Two generations side by side, the retiring one (g2) with its own host image set (bbb-test, as
  // cdk/test/media.test.ts builds it) and recording off; both sides read the same changed image and generations locks.
  { name: 'retiring-higher', dir: 'config/valid', layers: ['cluster', 'media'], cdkOut: false, app: true, secondSet: true },
  // Recording off and its recordings deleted: no retention run, no retention probe, no
  // recording files function, two alarms fewer; retainData keeps the log groups.
  { name: 'recordings-deleted', dir: 'config/valid', layers: ['scaler'], cdkOut: false, app: true },
  // hostMetrics true (landing S1-01a): the CloudWatch agent part in every host's cloud-config, the policy host-metrics.
  { name: 'host-metrics', dir: 'config/valid', layers: ['media'], cdkOut: false, app: true },
  // 30 networks and 8 TURN hosts (landing S1-05b): the relay rules that name the prefix list of own hosts (the network
  // facts come with the data layer's).
  { name: 'bounds', dir: 'config/valid', layers: ['network', 'data'], cdkOut: false, app: true },
  // vpcBlockPublicAccessExclusion true: one Block Public Access exclusion per public subnet (the network facts come with
  // the data layer's, as for bounds).
  { name: 'bpa-exclusion', dir: 'config/valid', layers: ['network', 'data'], cdkOut: false, app: true },
  // recording.offHost true with a worker of its own size (landing S1-06c): the recording worker's task definition,
  // queues, functions, rules and groups, the hand-off on the hosts (landing S1-06b) and the dead-letter alarm.
  { name: 'recording-offhost', dir: 'config/valid', layers: ['network', 'data', 'media', 'scaler'], cdkOut: false, app: true },
  // collabora.enabled with two tasks (landing S1-04): the Collabora groups, its image repository, its service, load
  // balancer, certificate and private zone, and bbb-web's own conversion on the hosts.
  // Registry is not compared here: only the example and no-docker-arn build its in-process facts (cdk/test/collabora.test.ts
  // checks the repository; the Terraform registry module takes the filtered image map of the root module).
  { name: 'collabora', dir: 'config/valid', layers: ['network', 'data', 'media'], cdkOut: false, app: true },
  // Platform eks in its preview (landings E02, E05, E06b): the Network, Data, Registry, Cluster, Frontend and Media layers (-c eksPreview=true,
  // -var eks_preview=true, without -target since landing F10; the
  // Scaler layer, module.scaler_eks, is compared by the Scaler block at the end, from this plan); the control plane's group, the EKS cluster role and its key
  // statements, the cluster, its access entries and the Kubernetes objects of the applier (landing E04).
  { name: 'eks', dir: 'config/valid', layers: ['network', 'data', 'cluster', 'frontend', 'media'], cdkOut: false, app: true, eks: true },
  // Platform eks without TURN (turn.hosts 0; landing E09, E08m-verify mutant T22): no NLB, no coturn objects.
  { name: 'eks-no-turn', dir: 'config/valid', layers: ['network', 'data', 'cluster', 'frontend', 'media'], cdkOut: false, app: true, eks: true },
  // Platform eks with g1 retiring beside g2 (landing E09b, E06c-verify mutants V02, V03, W02): two applier calls and the
  // generation guard over the slots of both; g2 runs the second host image set as in retiring-higher.
  { name: 'eks-retiring', dir: 'config/valid', layers: ['media'], cdkOut: false, app: true, eks: true, secondSet: true },
];
// The variant being compared; set before each one.
let CONFIG_NAME;
let config;
let TAGS;

/** Facts only one side has, by design. Each one names its reason; `variant` limits it to one configuration, `layer` to
 * the variants that compare that layer, `unless` leaves out one configuration. */
const UPSTREAM_REGISTRY = 'aws_ecr_pull_through_cache_rule has no argument for it (provider 6.72.0): CreatePullThroughCacheRule takes it as optional and the provider sends only the URL; PT1 reads what ECR records';
const AMI = 'CloudFormation resolves the {{resolve:ssm:...}} dynamic reference once per deploy and writes the AMI id into the launch template; a launch template has no such reference, so Terraform writes resolve:ssm:<parameter>, which EC2 resolves at each launch (Terraform addendum 3.2): a host launched after a new ECS AMI is published starts on it without a deploy. PT1 shows the AMI a host gets';
const ACM = 'CloudFormation creates and waits for the DNS validation record itself (DomainValidationOptions with HostedZoneId on AWS::CertificateManager::Certificate); the provider needs the record (aws_route53_record) and the wait (aws_acm_certificate_validation) as resources of their own. As CloudFormation leaves it (PT1), the record has TTL 300 and stays in the zone on teardown (lifecycle destroy = false)';
const WHOLE = 'depends_on in Terraform names whole resources, never one instance of a for_each: the resource waits for every instance (all helper policies, all three Scalelite services, all five listener rules) where CloudFormation names the one it needs; only more waiting, nothing starts earlier';
const SMTP_PLACEHOLDER = 'CloudFormation generates a placeholder value with the secret; in Terraform only the smtp-password helper writes the secret, because a version Terraform wrote would come back over the helper\'s credentials on a later apply (landing T07)';
const GUARD = 'Terraform calls the guard through aws_lambda_invocation (CRUD) without a stack: a delete cannot tell a teardown of the whole stage from a removal and refuses both while a slot runs (owner decision 2026-11-15, T06b), unless an apply before the destroy wrote the operator\'s TeardownUntil (variable teardown_until, landing T09); without a stack there is nothing for cloudformation:DescribeStacks to read';
const GUARD_ORDER = 'Terraform destroys what leaves the configuration before it updates what depends on it (measured with Terraform 1.17.2, landings E14 and E15b), so the guard\'s update comes after the groups, hooks, services, host rules and applier calls of a removed generation or of the slots a lower bbb.maxHosts removes; CloudFormation updates the guard first and deletes in its cleanup phase. Terraform therefore calls the guard once more per slot, destroyed before all of them: its delete refuses while the slot runs. The guard depends on these calls, so that -target on it carries them in the teardown\'s apply';
const K8S_AFTER = 'an access entry and its access policy are one resource in CloudFormation (AccessPolicies) and two in Terraform, so Terraform waits for the policy associations, all of them because depends_on names whole resources (the operators\' included, WHOLE), and for the invoke settings, which CloudFormation creates with the function; only more waiting, the call starts no earlier';
const CA_PARAMETER = 'CloudFormation limits the value of a stack export to 1024 characters and the cluster\'s CA data has 1560 (stage pe1, landing F1), so the Cluster layer of the CDK app writes it into the SSM parameter /bbb/<stage>/eks/certificate-authority, which the other layers read as a dynamic reference; a Terraform module output has no such limit, so the modules pass it on directly';
const KNOWN = [
  // re: one entry for the same fact of every slot.
  // The slot hosts resolve at launch in both forms (landing M01); TURN keeps the deploy-time reference in the CDK app.
  // Platform eks has no TURN hosts, so no launch template (landing E08); its TURN certificate is validated as on ECS.
  // Its generation guard (landing E06c) is called as on ECS, so the GUARD lines below hold for eks as well.
  { layer: 'media', side: 'cdk', re: /^turn:LaunchTemplate ami resolved at deploy$/, reason: AMI, unless: 'eks' },
  { layer: 'media', side: 'terraform', re: /^turn:LaunchTemplate ami resolved at launch$/, reason: AMI, unless: 'eks' },
  // eks-no-turn (landing E09) has no TURN certificate.
  { layer: 'media', side: 'terraform', fact: 'count media terraform-only aws_acm_certificate_validation=1', reason: ACM, unless: ['collabora', 'eks-no-turn'] },
  { layer: 'media', side: 'terraform', fact: 'count media terraform-only aws_route53_record(acm-validation)=1', reason: ACM, unless: ['collabora', 'eks-no-turn'] },
  { layer: 'media', side: 'terraform', re: /^turn:Certificate validated by a record CNAME in \S+ ttl=300 kept on teardown and aws_acm_certificate_validation$/, reason: ACM, unless: 'eks-no-turn' },
  // collabora.enabled (landing S1-04): the Collabora certificate beside TURN's.
  { variant: 'collabora', side: 'terraform', fact: 'count media terraform-only aws_acm_certificate_validation=2', reason: ACM },
  { variant: 'collabora', side: 'terraform', fact: 'count media terraform-only aws_route53_record(acm-validation)=2', reason: ACM },
  { variant: 'collabora', side: 'terraform', re: /^co:Certificate validated by a record CNAME in \S+ ttl=300 kept on teardown and aws_acm_certificate_validation$/, reason: ACM },
  // The Frontend layer.
  { layer: 'frontend', side: 'terraform', fact: 'count frontend terraform-only aws_acm_certificate_validation=2', reason: ACM },
  { layer: 'frontend', side: 'terraform', fact: 'count frontend terraform-only aws_route53_record(acm-validation)=3', reason: ACM },
  { layer: 'frontend', side: 'terraform', re: /^fe:(BbbHosts)?Certificate validated by a record CNAME in \S+ ttl=300 kept on teardown and aws_acm_certificate_validation$/, reason: ACM },
  { layer: 'frontend', side: 'cdk', re: /^fe:(DbUsers|Smtp|GreenlightSetup)HelperFunction after=fe:\1HelperRoleDefaultPolicy$/, reason: WHOLE },
  { layer: 'frontend', side: 'terraform', re: /^fe:(DbUsers|Smtp|GreenlightSetup)HelperFunction after=fe:DbUsersHelperRoleDefaultPolicy,(fe:GreenlightSetupHelperRoleDefaultPolicy,)?fe:SmtpHelperRoleDefaultPolicy$/, reason: WHOLE },
  // Exact facts, so that a lost dependency still shows: what CloudFormation names, and what Terraform waits for.
  { layer: 'frontend', side: 'cdk', fact: 'fe:scalelitenginxService after=fe:AlbHttpsScaleliteRule,fe:InternalAlbHttpsScaleliteRule,fe:scaleliteapiService', reason: WHOLE, unless: 'eks' },
  { layer: 'frontend', side: 'terraform', fact: `fe:scalelitenginxService after=${['AlbHttpsGreenlightRule', 'AlbHttpsScaleliteBlockedRule', 'AlbHttpsScaleliteRule', 'InternalAlbHttpsGreenlightRule', 'InternalAlbHttpsScaleliteBlockedRule', 'InternalAlbHttpsScaleliteRule', 'scaleliteapiService', 'scalelitepollerService', 'scaleliterecordingimporterService'].map((x) => `fe:${x}`).join(',')}`, reason: WHOLE, unless: 'eks' },
  { layer: 'frontend', side: 'cdk', fact: 'fe:greenlightService after=fe:AlbHttpsGreenlightRule,fe:DbUsersHelperUsers,fe:GreenlightSetupHelperRun,fe:InternalAlbHttpsGreenlightRule,fe:PrivateRecordScalelite,fe:scalelitenginxService', reason: WHOLE, unless: 'eks' },
  { layer: 'frontend', side: 'terraform', fact: `fe:greenlightService after=${['AlbHttpsGreenlightRule', 'AlbHttpsScaleliteBlockedRule', 'AlbHttpsScaleliteRule', 'DbUsersHelperUsers', 'GreenlightSetupHelperRun', 'InternalAlbHttpsGreenlightRule', 'InternalAlbHttpsScaleliteBlockedRule', 'InternalAlbHttpsScaleliteRule', 'PrivateRecordScalelite', 'scalelitenginxService'].map((x) => `fe:${x}`).join(',')}`, reason: WHOLE, unless: 'eks' },
  { layer: 'frontend', side: 'cdk', re: /^fe:SmtpSecret kms=key removal=delete value=generated\(/, reason: SMTP_PLACEHOLDER },
  { layer: 'frontend', side: 'terraform', re: /^fe:SmtpSecret kms=key removal=delete value=none "scalable-bigbluebutton (example|eks|eks-no-turn): SES SMTP user name and password of Greenlight \(written by the smtp-password helper\)"$/, reason: SMTP_PLACEHOLDER },
  { layer: 'frontend', side: 'terraform', fact: 'count frontend terraform-only aws_secretsmanager_secret_version=1', reason: 'CloudFormation keeps a secret value in the AWS::SecretsManager::Secret itself; the provider has a resource of its own for it' },
  { layer: 'media', side: 'cdk', re: /^guard:HelperRole policy \{"Action":\["cloudformation:DescribeStacks"\]/, reason: GUARD },
  { layer: 'media', side: 'cdk', fact: 'guard:HelperGuard on delete lets a teardown of the whole stack through', reason: GUARD },
  { layer: 'media', side: 'terraform', fact: 'guard:HelperGuard on delete refuses while a slot runs (no stack to read), unless the apply before wrote TeardownUntil', reason: GUARD },
  { layer: 'data', side: 'terraform', fact: 'count data terraform-only aws_secretsmanager_secret_version=14', reason: 'CloudFormation keeps a secret value in the AWS::SecretsManager::Secret itself; the provider has a resource of its own for it' },
  { layer: 'data', side: 'terraform', fact: 'count data terraform-only aws_efs_backup_policy=1', reason: 'BackupPolicy is a property of AWS::EFS::FileSystem in CloudFormation, a resource of its own in Terraform' },
  { layer: 'data', side: 'terraform', fact: 'count data terraform-only aws_efs_file_system_policy=1', reason: 'FileSystemPolicy is a property of AWS::EFS::FileSystem in CloudFormation, a resource of its own in Terraform' },
  // Platform eks with a retiring generation (landing E09b): Terraform's call per generation (for_each) waits for the
  // Pod Identity and the role policy of every generation, CloudFormation's for those of its own. Terraform can wait
  // for one instance of a for_each with a fixed key, but a call cannot wait for the instance of its own key: depends_on
  // with each.key is refused, and a reference with each.key waits for every instance (landing E12b and its
  // verification, measured with Terraform 1.17.2). Only the waiting is known: since landing E12b the call's input, with its target groups, is a
  // fact of its own and compared.
  { variant: 'eks-retiring', layer: 'media', side: 'cdk', re: /^(g[12]):K8sApply after( policies=\1:PodRoleDefaultPolicy|=\1:PodIdentity,presentation:HelperFile)$/, reason: WHOLE },
  { variant: 'eks-retiring', layer: 'media', side: 'terraform', re: /^g[12]:K8sApply after( policies=g1:PodRoleDefaultPolicy,g2:PodRoleDefaultPolicy|=g1:PodIdentity,g2:PodIdentity,presentation:HelperFile)$/, reason: WHOLE },
  // Platform eks (landing F1): the parameter with the cluster's CA data exists in the CDK app only.
  { variant: 'eks', layer: 'cluster', side: 'cdk', fact: 'count cluster cdk-only AWS::SSM::Parameter', reason: CA_PARAMETER },
  // Landing E15b (E14 on eks per generation): the guard call per slot, Terraform only, on both platforms. Each names its
  // slot alone; on eks it waits for the host rules and every applier call, on ecs for the groups, services and host
  // rules, and (a fact of its own, since after= leaves them out) the termination hooks and the generations' role
  // policies. The guard waits for every one of them (its own fact, so that the guard's other waiting stays compared).
  { layer: 'media', side: 'terraform', re: /^count media terraform-only aws_lambda_invocation\(guard-slot\)=[1-9]\d*$/, reason: GUARD_ORDER },
  { layer: 'media', side: 'terraform', re: /^guard:HelperGuard after slot guard calls=(guard:Slot(g\d+-\d+),?)+$/, reason: GUARD_ORDER },
  { variant: 'eks', layer: 'media', side: 'terraform', re: /^guard:Slot(g\d+-\d+) function=guard:HelperFunction input=\{"KubeFunction":"guard:Kube","Project":"scalable-bigbluebutton","Slots":\["\1"\],"Stage":"[\w-]+"\} after=(?=.*ListenerRule)(?=.*K8sApply)(g\d+(-\d+)?:(InternalListenerRule|ListenerRule|K8sApply),?)+$/, reason: GUARD_ORDER },
  { layer: 'media', side: 'terraform', re: /^guard:Slot(g\d+-\d+) function=guard:HelperFunction input=\{"Project":"scalable-bigbluebutton","Slots":\["\1"\],"Stage":"[\w-]+"\} after=(?=.*AutoScalingGroup)(?=.*Service(,|$))(?=.*ListenerRule)((g\d+-\d+:(AutoScalingGroup|InternalListenerRule|ListenerRule|baseService|meetService)|metricFilter:\/bbb\/[\w-]+\/bbb-base-g\d+:HandoffFailures),?)+$/, reason: GUARD_ORDER, unless: ['eks', 'recording-offhost'] },
  // recording.offHost: also the generations' log metric filters HandoffFailures.
  { variant: 'recording-offhost', layer: 'media', side: 'terraform', re: /^guard:Slot(g\d+-\d+) function=guard:HelperFunction input=\{"Project":"scalable-bigbluebutton","Slots":\["\1"\],"Stage":"[\w-]+"\} after=(?=.*metricFilter:)(?=.*AutoScalingGroup)(?=.*Service(,|$))(?=.*ListenerRule)((g\d+-\d+:(AutoScalingGroup|InternalListenerRule|ListenerRule|baseService|meetService)|metricFilter:\/bbb\/[\w-]+\/bbb-base-g\d+:HandoffFailures),?)+$/, reason: GUARD_ORDER },
  { variant: 'eks', layer: 'media', side: 'terraform', re: /^guard:Slotg\d+-\d+ after hooks and policies=none$/, reason: GUARD_ORDER },
  { layer: 'media', side: 'terraform', re: /^guard:Slotg\d+-\d+ after hooks and policies=(?=.*aws_autoscaling_lifecycle_hook\.slot\[)(?=.*aws_iam_role_policy\.slot_instance\[)(?=.*aws_iam_role_policy\.slot_execution\[)(tf:module\.media\.(aws_autoscaling_lifecycle_hook\.slot|aws_iam_role_policy\.(slot_instance|slot_instance_host_metrics|slot_execution|slot_task)|aws_iam_role_policy_attachment\.slot_instance_ssm)\["[\w/-]+"\],?)+$/, reason: GUARD_ORDER, unless: 'eks' },
  // Platform eks (landing E04): what the applier's call waits for (layer cluster: eks-retiring compares Media only).
  { variant: 'eks', layer: 'cluster', side: 'cdk', re: /^k8s:Apply function=k8s:Function input=.* after=eks:ApplierAccess,eks:NodeAccess$/, reason: K8S_AFTER },
  { variant: 'eks', layer: 'cluster', side: 'terraform', re: /^k8s:Apply function=k8s:Function input=.* after=k8s:FunctionEventInvokeConfig,tf:module\.cluster\.aws_eks_access_policy_association\.this\["AdminAccess"\],tf:module\.cluster\.aws_eks_access_policy_association\.this\["ApplierAccess"\],tf:module\.cluster\.aws_eks_access_policy_association\.this\["NodeAccess"\]$/, reason: K8S_AFTER },
  { side: 'cdk', variant: 'example', fact: 'cacheRule docker-hub upstreamRegistry=docker-hub', reason: UPSTREAM_REGISTRY },
  { layer: 'registry', side: 'cdk', fact: 'cacheRule ecr-public upstreamRegistry=ecr-public', reason: UPSTREAM_REGISTRY },
];

// ---- shared helpers

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const json = (v) => JSON.stringify(sorted(v));
const list = (v) => (v === undefined || v === null ? [] : [v].flat());
/** One IAM statement in a form both sides share: actions sorted, single values as arrays. */
const statement = (s, resolve) => json({
  Sid: s.Sid, Effect: s.Effect, Principal: s.Principal, Action: list(s.Action).sort(),
  Resource: list(s.Resource).map(resolve).sort(), Condition: s.Condition,
});
/**
 * An alarm's metric math queries in one form for both sides, sorted by id: id=expression, or
 * id=namespace/metric dimensions statistic period, with return data.
 */
const queries = (qs, dim) => qs.map((q) => `${q.id}=${q.expression ?? `${q.namespace}/${q.metric} ${json(Object.fromEntries(q.dimensions.map(([k, v]) => [k, dim(k, v)])))} ${q.stat} ${q.period}`} return=${q.returnData}`).sort().join(';') || 'none';
/** A dashboard body's widgets, one fact each; `dim` resolves a metric line's dimension value by its name. */
const dashboardWidgets = (id, body, dim) => body.widgets.map((w, i) => `${id} widget ${i} ${json({ ...w, properties: { ...w.properties,
  metrics: w.properties.metrics.map((m) => m.map((v, j) => (j >= 3 && j % 2 === 1 && typeof v === 'string' ? dim(m[j - 1], v) : v))) } })}`);
/** The layers a template imports values from (Fn::ImportValue of a Bbb-<stage>-<Layer> export). */
const imports = (t) => [...new Set((JSON.stringify(t).match(/"Fn::ImportValue":"Bbb-[^"]+?-(\w+):/g) ?? []).map((m) => m.match(/-(\w+):$/)[1].toLowerCase()))].sort();
const tagged = (tags) => Object.entries(TAGS).every(([k, v]) => tags?.[k] === v);
const isIntrinsic = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && /^(Ref|Fn::)/.test(Object.keys(v)[0]);
/** v with every reference in it resolved by `resolve` (CloudFormation intrinsics, or Terraform mock ids and ARNs). */
const deep = (v, resolve) => (Array.isArray(v) ? v.map((x) => deep(x, resolve)) : isIntrinsic(v) ? resolve(v)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, resolve)])) : resolve(v));
/** Keys as the ECS API writes them (CloudFormation's ContainerDefinitions use the same names, capitalized). */
const camel = (v) => (Array.isArray(v) ? v.map(camel) : v !== null && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k[0].toLowerCase() + k.slice(1), camel(x)])) : v);
/** An IAM statement like statement(), with references in Resource and Condition resolved. */
const statementDeep = (s, resolve) => json({
  Sid: s.Sid, Effect: s.Effect, Principal: s.Principal, Action: list(s.Action).sort(),
  Resource: list(s.Resource).map((x) => deep(x, resolve)).sort(),
  // The order of a condition's values does not matter to IAM; CDK lists them in the order of the grants.
  Condition: s.Condition && Object.fromEntries(Object.entries(deep(s.Condition, resolve)).map(([op, kv]) => [op, Object.fromEntries(Object.entries(kv).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]))])),
});
/** A function's environment: a value that is a JSON object or list compared parsed (SCALER_PARAMS). */
const environment = (vars) => json(Object.fromEntries(Object.entries(vars).map(([k, v]) => {
  if (typeof v !== 'string' || !/^[[{]/.test(v)) return [k, v];
  try { return [k, sorted(JSON.parse(v))]; } catch { return [k, v]; }
})));
/** v without null values and without empty objects and lists, which ECS treats as absent. */
const clean = (v) => {
  if (Array.isArray(v)) return v.map(clean);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])
    .filter(([, x]) => x !== null && x !== undefined && !(typeof x === 'object' && Object.keys(x).length === 0)));
};
/** The second host image set of variant secondSet and the generations that run it (as cdk/test/media.test.ts). */
const DIGEST = (c) => `sha256:${c.repeat(64)}`;
function secondSet(lock, base) {
  const set = JSON.parse(JSON.stringify(lock.hostImageSets?.[base] ?? lock.sets[base]));
  set.images['bbb-web'].ref = `alangecker/bbb-docker-web:v4.0.3@${DIGEST('b')}`;
  set.images.alpine.ref = `example/other-alpine:1.0@${DIGEST('c')}`;
  return set;
}
const rule = (dir, group, proto, from, to, peer, description) => `${dir} sg:${group} ${proto} ${from}-${to} ${peer} "${description}"`;

/** CloudFormation type -> Terraform type, for the counts. Rules are compared one by one, not counted. */
const TYPES = {
  'AWS::EC2::VPC': 'aws_vpc', 'AWS::EC2::Subnet': 'aws_subnet', 'AWS::EC2::RouteTable': 'aws_route_table',
  'AWS::EC2::SubnetRouteTableAssociation': 'aws_route_table_association', 'AWS::EC2::Route': 'aws_route',
  'AWS::EC2::InternetGateway': 'aws_internet_gateway', 'AWS::EC2::VPCEndpoint': 'aws_vpc_endpoint',
  'AWS::EC2::SecurityGroup': 'aws_security_group', 'AWS::EC2::PrefixList': 'aws_ec2_managed_prefix_list', 'AWS::EC2::NatGateway': 'aws_nat_gateway', 'AWS::EC2::EIP': 'aws_eip',
  'AWS::EC2::VPCBlockPublicAccessExclusion': 'aws_vpc_block_public_access_exclusion',
  'AWS::KMS::Key': 'aws_kms_key', 'AWS::KMS::Alias': 'aws_kms_alias', 'AWS::Logs::LogGroup': 'aws_cloudwatch_log_group', 'AWS::Logs::MetricFilter': 'aws_cloudwatch_log_metric_filter',
  'AWS::IAM::Role': 'aws_iam_role', 'AWS::IAM::Policy': 'aws_iam_role_policy', 'AWS::EC2::FlowLog': 'aws_flow_log',
  'AWS::SecretsManager::Secret': 'aws_secretsmanager_secret', 'AWS::RDS::DBClusterParameterGroup': 'aws_rds_cluster_parameter_group',
  'AWS::RDS::DBSubnetGroup': 'aws_db_subnet_group', 'AWS::RDS::DBCluster': 'aws_rds_cluster', 'AWS::RDS::DBInstance': 'aws_rds_cluster_instance',
  'AWS::ElastiCache::SubnetGroup': 'aws_elasticache_subnet_group', 'AWS::ElastiCache::ReplicationGroup': 'aws_elasticache_replication_group',
  'AWS::EFS::FileSystem': 'aws_efs_file_system', 'AWS::EFS::MountTarget': 'aws_efs_mount_target', 'AWS::EFS::AccessPoint': 'aws_efs_access_point',
  'AWS::ECR::Repository': 'aws_ecr_repository', 'AWS::ECR::PullThroughCacheRule': 'aws_ecr_pull_through_cache_rule',
  'AWS::ECR::RepositoryCreationTemplate': 'aws_ecr_repository_creation_template',
  // Cluster and Media
  'AWS::ECS::Cluster': 'aws_ecs_cluster', 'AWS::ECS::ClusterCapacityProviderAssociations': 'aws_ecs_cluster_capacity_providers',
  'AWS::ServiceDiscovery::PrivateDnsNamespace': 'aws_service_discovery_private_dns_namespace', 'AWS::IAM::InstanceProfile': 'aws_iam_instance_profile',
  'AWS::EC2::LaunchTemplate': 'aws_launch_template', 'AWS::AutoScaling::AutoScalingGroup': 'aws_autoscaling_group',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'aws_lb', 'AWS::ElasticLoadBalancingV2::TargetGroup': 'aws_lb_target_group',
  'AWS::ElasticLoadBalancingV2::Listener': 'aws_lb_listener', 'AWS::CertificateManager::Certificate': 'aws_acm_certificate',
  'AWS::Route53::RecordSet': 'aws_route53_record', 'AWS::ECS::TaskDefinition': 'aws_ecs_task_definition', 'AWS::ECS::Service': 'aws_ecs_service',
  // Slot generations and the guard
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'aws_lb_listener_rule', 'AWS::Lambda::Function': 'aws_lambda_function',
  'AWS::Lambda::EventInvokeConfig': 'aws_lambda_function_event_invoke_config', 'Custom::GenerationGuard': 'aws_lambda_invocation',
  // Frontend; a policy of a group counts as aws_iam_group_policy.
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': 'aws_lb_listener_certificate', 'AWS::Route53::HostedZone': 'aws_route53_zone',
  'AWS::SES::EmailIdentity': 'aws_sesv2_email_identity', 'AWS::IAM::Group': 'aws_iam_group', 'AWS::IAM::User': 'aws_iam_user',
  'AWS::IAM::Policy(group)': 'aws_iam_group_policy', 'Custom::DbUsers': 'aws_lambda_invocation', 'Custom::SmtpPassword': 'aws_lambda_invocation',
  'Custom::GreenlightSetup': 'aws_lambda_invocation', 'Custom::DefaultPresentation': 'aws_lambda_invocation',
  // Scaler; an event rule's targets are compared as part of the rule.
  'AWS::SNS::Topic': 'aws_sns_topic', 'AWS::SNS::TopicPolicy': 'aws_sns_topic_policy', 'AWS::SNS::Subscription': 'aws_sns_topic_subscription',
  'AWS::Scheduler::ScheduleGroup': 'aws_scheduler_schedule_group', 'AWS::Scheduler::Schedule': 'aws_scheduler_schedule',
  'AWS::Events::Rule': 'aws_cloudwatch_event_rule', 'AWS::Lambda::Permission': 'aws_lambda_permission', 'AWS::CloudWatch::Alarm': 'aws_cloudwatch_metric_alarm',
  // The recording worker (Media, landing S1-06c).
  'AWS::SQS::Queue': 'aws_sqs_queue', 'AWS::SQS::QueuePolicy': 'aws_sqs_queue_policy', 'AWS::Lambda::EventSourceMapping': 'aws_lambda_event_source_mapping',
  // The stage's dashboard.
  'AWS::CloudWatch::Dashboard': 'aws_cloudwatch_dashboard',
  // Platform eks (landing E02): an access entry's policy (AccessPolicies) is compared as part of the entry.
  'AWS::EKS::Cluster': 'aws_eks_cluster', 'AWS::EKS::AccessEntry': 'aws_eks_access_entry', 'AWS::EKS::Addon': 'aws_eks_addon',
  // Platform eks (landing E04): the applier's call.
  'Custom::K8sApply': 'aws_lambda_invocation',
  // Platform eks (landing E05): the Pod Identity of the Frontend workloads.
  'AWS::EKS::PodIdentityAssociation': 'aws_eks_pod_identity_association',
};
// Counted as their counterpart: the gateway attachment is the gateway's vpc_id; the rules are compared one by one; a
// repository's lifecycle policy (a property in CloudFormation) is compared as part of the repository. A role's inline
// Policies count as aws_iam_role_policy.
// A warm pool is a resource of its own in CloudFormation and a block of the Auto Scaling group in Terraform; it is
// compared as part of the group.
const CDK_FOLDED = ['AWS::CDK::Metadata', 'AWS::EC2::VPCGatewayAttachment', 'AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress', 'AWS::AutoScaling::WarmPool'];
// A user's group membership (a property in CloudFormation) is compared as part of the user.
// A slot group's lifecycle hooks are compared as part of the group, as in CloudFormation.
// An access entry's policy association and a role's managed policy attachments are compared as part of the entry and the role.
const TF_FOLDED = ['aws_eks_access_policy_association', 'aws_iam_role_policy_attachment', 'aws_vpc_security_group_ingress_rule', 'aws_vpc_security_group_egress_rule', 'aws_ecr_lifecycle_policy', 'aws_iam_user_group_membership', 'aws_cloudwatch_event_target', 'aws_autoscaling_lifecycle_hook', 'aws_sqs_queue_redrive_policy'];
// The types cdk/test/network-data.test.ts and registry.test.ts require to carry the tags.
const MUST_TAG = ['AWS::EC2::VPC', 'AWS::EC2::Subnet', 'AWS::EC2::SecurityGroup', 'AWS::KMS::Key', 'AWS::RDS::DBCluster', 'AWS::RDS::DBInstance',
  'AWS::ElastiCache::ReplicationGroup', 'AWS::EFS::FileSystem', 'AWS::EFS::AccessPoint', 'AWS::SecretsManager::Secret', 'AWS::Logs::LogGroup', 'AWS::EC2::FlowLog',
  'AWS::ECR::Repository', 'AWS::IAM::Role'];

// ---- CDK side

const SG_NAMES = { Alb: 'alb', InternalAlb: 'internalAlb', Probe: 'probe', Task: 'tasks', BbbHost: 'bbbHost', Database: 'database', Cache: 'cache', FileSystem: 'fileSystem', RecordingFiles: 'recordingFiles', RecordingWorker: 'recordingWorker', HandoffFiles: 'handoffFiles', CollaboraLoadBalancer: 'collaboraLoadBalancer', Collabora: 'collabora', TurnLoadBalancer: 'turnLoadBalancer', TurnHost: 'turnHost', EksControlPlane: 'eksControlPlane', EksApplier: 'eksApplier', SecretsManagerEndpoint: 'secretsManagerEndpoint' };
const H = '[0-9A-F]{8}';
// The cluster's resources by type, the TURN resources by their construct id (Turn<Id><hash> -> turn:<Id>).
/** Terraform addresses (without module) of the Cluster and Media resources, by the names the CDK side gives them. */
const TF_NAMES = {
  'aws_ecs_cluster.this[0]': 'cluster', 'aws_ecs_cluster_capacity_providers.this[0]': 'capacityProviders', 'aws_service_discovery_private_dns_namespace.this[0]': 'namespace',
  'aws_iam_role_policy.eks_applier[0]': 'eks:ApplierPolicy', 'aws_lambda_function.k8s_apply[0]': 'k8s:Function', 'aws_lambda_function_event_invoke_config.k8s_apply[0]': 'k8s:FunctionEventInvokeConfig', 'aws_lambda_invocation.k8s_apply[0]': 'k8s:Apply',
  'aws_eks_cluster.this[0]': 'eksCluster', 'aws_iam_role.eks_node[0]': 'eks:NodeRole', 'aws_iam_role.eks_applier[0]': 'eks:ApplierRole', 'aws_iam_role.eks_cluster[0]': 'eks:ClusterRole',
  'aws_iam_role.turn_instance[0]': 'turn:InstanceRole', 'aws_iam_role.turn_execution[0]': 'turn:ExecutionRole', 'aws_iam_role.turn_task[0]': 'turn:TaskRole',
  'aws_iam_instance_profile.turn[0]': 'turn:InstanceProfile', 'aws_launch_template.turn[0]': 'turn:LaunchTemplate', 'aws_lb.turn[0]': 'turn:LoadBalancer',
  'aws_lb_target_group.turn["tcp"]': 'turn:TcpTargets', 'aws_lb_target_group.turn["udp"]': 'turn:UdpTargets',
  'aws_lb_listener.turn_tls[0]': 'turn:LoadBalancerTls', 'aws_lb_listener.turn_udp[0]': 'turn:LoadBalancerUdp', 'aws_acm_certificate.turn[0]': 'turn:Certificate',
  'aws_route53_record.turn[0]': 'turn:Record', 'aws_autoscaling_group.turn[0]': 'turn:AutoScalingGroup', 'aws_ecs_task_definition.turn[0]': 'turn:TaskDefinition',
  'aws_ecs_service.turn[0]': 'turn:Service',
  // TURN of platform eks (landing E08, EksTurnService): the pods' role, its policy, the association and the applier call.
  'aws_iam_role.turn_pod[0]': 'turn:PodRole', 'aws_iam_role_policy.turn_pod[0]': 'turn:PodRoleDefaultPolicy',
  'aws_eks_pod_identity_association.turn[0]': 'turn:PodIdentity', 'aws_lambda_invocation.turn_k8s_apply[0]': 'turn:K8sApply',
  // The office conversion (landing S1-04): Collabora<Id> -> co:<Id>.
  'aws_iam_role.collabora_task[0]': 'co:TaskRole', 'aws_iam_role.collabora_execution[0]': 'co:ExecutionRole',
  'aws_iam_role_policy.collabora_execution[0]': 'co:ExecutionRoleDefaultPolicy', 'aws_ecs_task_definition.collabora[0]': 'co:TaskDefinition',
  'aws_ecs_service.collabora[0]': 'co:Service', 'aws_lb.collabora[0]': 'co:LoadBalancer', 'aws_lb_listener.collabora[0]': 'co:LoadBalancerHttps',
  'aws_lb_target_group.collabora[0]': 'co:TargetGroup', 'aws_acm_certificate.collabora[0]': 'co:Certificate',
  'aws_route53_zone.collabora[0]': 'co:PrivateZone', 'aws_route53_record.collabora[0]': 'co:PrivateRecord',
};
const CDK_TYPE_NAMES = { 'AWS::EKS::Cluster': 'eksCluster', 'AWS::ECS::Cluster': 'cluster', 'AWS::ECS::ClusterCapacityProviderAssociations': 'capacityProviders', 'AWS::ServiceDiscovery::PrivateDnsNamespace': 'namespace' };
/** The Media resources compared: TURN (construct Turn), the slot generations and the guard. */
const CDK_NAMES = [
  [new RegExp(`^Vpc${H}$`), () => 'vpc'],
  // Landing S1-05b: the prefix list of the stage's own host addresses.
  [/^OwnHostsPrefixList$/, () => 'pl:ownHosts'],
  [new RegExp(`^VpcIGW${H}$`), () => 'igw'],
  [new RegExp(`^Vpc(public|data)Subnet(\\d)Subnet${H}$`), (m) => `subnet:${m[1] === 'public' ? 'public' : 'isolated'}[${m[2] - 1}]`],
  [new RegExp(`^(\\w+?)SecurityGroup${H}$`), (m) => (SG_NAMES[m[1]] ? `sg:${SG_NAMES[m[1]]}` : undefined)],
  [new RegExp(`^Key${H}$`), () => 'key'],
  [new RegExp(`^FlowLogIAMRole${H}$`), () => 'role:flowLog'],
  // Platform eks (landing E02): the cluster role (Data), the node and applier roles and the access entries (Cluster).
  [new RegExp(`^Eks(Cluster|Node|Applier)Role${H}$`), (m) => `eks:${m[1]}Role`],
  [/^(Node|Applier|Admin)Access$/, (m) => `eks:${m[1]}Access`],
  // Landing E04: the applier function, its invoke settings and its call (K8sApply<Id> -> k8s:<Id>, K8sApply -> k8s:Apply).
  [new RegExp(`^K8sApply(\\w*?)(${H})?$`), (m) => `k8s:${m[1] || 'Apply'}`],
  [new RegExp(`^EksApplierRoleDefaultPolicy${H}$`), () => 'eks:ApplierPolicy'],
  [new RegExp(`^Secret(\\w+)${H}$`), (m) => `secret:generated.${m[1]}`],
  [new RegExp(`^RedisUrl(\\w+)${H}$`), (m) => `secret:redisUrl.${m[1]}`],
  [new RegExp(`^LivekitKeys${H}$`), () => 'secret:livekitKeys'],
  [new RegExp(`^DatabaseUser(\\w+)${H}$`), (m) => `secret:databaseUser.${m[1]}`],
  [/^Cache$/, () => 'cache'],
  [new RegExp(`^Database${H}$`), () => 'database'],
  [new RegExp(`^Database(writer|reader)${H}$`), (m) => `instance:${m[1]}`],
  [new RegExp(`^FileSystem${H}$`), () => 'fileSystem'],
  [new RegExp(`^CreationTemplateRole${H}$`), () => 'role:creationTemplate'],
  [new RegExp(`^Turn(\\w+?)${H}$`), (m) => `turn:${m[1]}`],
  [new RegExp(`^Collabora(\\w+?)${H}$`), (m) => `co:${m[1]}`],
  // Generation<gN><gN><k><Id> -> gN-k:<Id> (slot), Generation<gN><Id> -> gN:<Id>, GenerationGuard<Id> -> guard:<Id>.
  [new RegExp(`^GenerationGuard(\\w+?)${H}$`), (m) => `guard:${m[1]}`],
  // DefaultPresentation<Id> -> presentation:<Id> (the stored default.pdf, landing RC4).
  [new RegExp(`^DefaultPresentation(\\w+?)${H}$`), (m) => `presentation:${m[1]}`],
  // RecordingWorker<Id> -> rw:<Id> (landing S1-06c); the ids of the event source mapping and of a rule's permission carry
  // the stack name and the function's path.
  [/^RecordingWorker\w+SqsEventSource\w+$/, () => 'rw:EventSourceMapping'],
  [/^RecordingWorker(\w+?Rule)Allow\w+$/, (m) => `rw:${m[1]}Permission`],
  [new RegExp(`^RecordingWorker(\\w+?)${H}$`), (m) => `rw:${m[1]}`],
  [new RegExp(`^Generation(g\\d+)\\1(\\d)(\\w+?)${H}$`), (m) => `${m[1]}-${m[2]}:${m[3]}`],
  [new RegExp(`^Generation(g\\d+)(\\w+?)${H}$`), (m) => `${m[1]}:${m[2]}`],
];
/** Terraform addresses of the slot generations and the guard, by the names the CDK side gives them. */
/** The keys of local.rw_functions in modules/media/recording-worker.tf, by the CDK ids of cdk/lib/recording-worker.ts. */
const RW_FUNCTIONS = { handoff: 'RecordingHandoff', start: 'RecordingStart', files: 'HandoffFiles' };
const TF_SLOT_NAMES = [
  [/^aws_iam_role\.slot_instance\["(g\d+)"\]$/, (m) => `${m[1]}:InstanceRole`],
  [/^aws_iam_instance_profile\.slot\["(g\d+)"\]$/, (m) => `${m[1]}:InstanceProfile`],
  [/^aws_iam_role\.slot_(task|execution)\["(g\d+)\/(base|meet)"\]$/, (m) => `${m[2]}:Roles${m[3]}${m[1] === 'task' ? 'TaskRole' : 'ExecutionRole'}`],
  [/^aws_launch_template\.slot\["(g\d+-\d+)"\]$/, (m) => `${m[1]}:LaunchTemplate`],
  [/^aws_autoscaling_group\.slot\["(g\d+-\d+)"\]$/, (m) => `${m[1]}:AutoScalingGroup`],
  [/^aws_lb_target_group\.slot\["(g\d+-\d+)\/(public|internal)"\]$/, (m) => `${m[1]}:${m[2] === 'internal' ? 'Internal' : ''}TargetGroup`],
  [/^aws_lb_listener_rule\.slot\["(g\d+-\d+)\/(public|internal)"\]$/, (m) => `${m[1]}:${m[2] === 'internal' ? 'Internal' : ''}ListenerRule`],
  [/^aws_ecs_task_definition\.slot\["(g\d+-\d+)\/(base|meet)"\]$/, (m) => `${m[1]}:${m[2]}TaskDefinition`],
  [/^aws_ecs_service\.slot\["(g\d+-\d+)\/(base|meet)"\]$/, (m) => `${m[1]}:${m[2]}Service`],
  [/^aws_iam_role\.guard(\[0\])?$/, () => 'guard:HelperRole'],
  [/^aws_iam_role_policy\.guard(\[0\])?$/, () => 'guard:HelperRoleDefaultPolicy'],
  [/^aws_lambda_function\.guard(\[0\])?$/, () => 'guard:HelperFunction'],
  [/^aws_lambda_function_event_invoke_config\.guard(\[0\])?$/, () => 'guard:HelperFunctionEventInvokeConfig'],
  [/^aws_lambda_invocation\.guard(\[0\])?$/, () => 'guard:HelperGuard'],
  // Landing E15b: Terraform's guard call per slot, which the CDK app does not need (GUARD_ORDER).
  [/^aws_lambda_invocation\.guard_slot\["(g\d+-\d+)"\]$/, (m) => `guard:Slot${m[1]}`],
  // Platform eks (landing E06c, EksGenerationGuard of cdk/lib/eks-media-stack.ts): the guard's kube function.
  [/^aws_iam_role\.guard_kube\[0\]$/, () => 'guard:KubeRole'],
  [/^aws_iam_role_policy\.guard_kube\[0\]$/, () => 'guard:KubeRoleDefaultPolicy'],
  [/^aws_lambda_function\.guard_kube\[0\]$/, () => 'guard:Kube'],
  // Platform eks (landing E06b, cdk/lib/eks-media-stack.ts): per generation the slots' Pod Identity and the applier call.
  [/^aws_iam_role\.slot_pod\["(g\d+)"\]$/, (m) => `${m[1]}:PodRole`],
  [/^aws_iam_role_policy\.slot_pod\["(g\d+)"\]$/, (m) => `${m[1]}:PodRoleDefaultPolicy`],
  [/^aws_eks_pod_identity_association\.slot\["(g\d+)"\]$/, (m) => `${m[1]}:PodIdentity`],
  [/^aws_lambda_invocation\.k8s_slots\["(g\d+)"\]$/, (m) => `${m[1]}:K8sApply`],
  [/^aws_iam_role\.default_presentation$/, () => 'presentation:HelperRole'],
  [/^aws_iam_role_policy\.default_presentation$/, () => 'presentation:HelperRoleDefaultPolicy'],
  [/^aws_lambda_function\.default_presentation$/, () => 'presentation:HelperFunction'],
  [/^aws_lambda_function_event_invoke_config\.default_presentation$/, () => 'presentation:HelperFunctionEventInvokeConfig'],
  [/^aws_lambda_invocation\.default_presentation$/, () => 'presentation:HelperFile'],
  [/^aws_secretsmanager_secret\.default_presentation$/, () => 'presentation:Secret'],
  // The recording worker (landing S1-06c).
  [/^aws_iam_role\.recording_worker_(task|execution)\[0\]$/, (m) => `rw:${m[1] === 'task' ? 'Task' : 'Execution'}Role`],
  [/^aws_iam_role_policy\.recording_worker_(task|execution)\[0\]$/, (m) => `rw:${m[1] === 'task' ? 'Task' : 'Execution'}RoleDefaultPolicy`],
  // The start function of landing S1-06f: RecordingStart beside RecordingHandoff.
  [/^aws_iam_role\.recording_worker_function\["(handoff|start|files)"\]$/, (m) => `rw:${RW_FUNCTIONS[m[1]]}Role`],
  [/^aws_iam_role_policy\.recording_worker_(handoff|start|files)\[0\]$/, (m) => `rw:${RW_FUNCTIONS[m[1]]}RoleDefaultPolicy`],
  [/^aws_lambda_function\.recording_worker_(handoff|start|files)\[0\]$/, (m) => `rw:${RW_FUNCTIONS[m[1]]}`],
  [/^aws_ecs_task_definition\.recording_worker\[0\]$/, () => 'rw:TaskDefinition'],
  [/^aws_sqs_queue\.recording(_dead)?\[0\]$/, (m) => (m[1] ? 'rw:DeadLetterQueue' : 'rw:Queue')],
  [/^aws_sqs_queue_policy\.recording\["(queue|dead)"\]$/, (m) => (m[1] === 'dead' ? 'rw:DeadLetterQueuePolicy' : 'rw:QueuePolicy')],
  [/^aws_lambda_event_source_mapping\.recording_worker\[0\]$/, () => 'rw:EventSourceMapping'],
  [/^aws_cloudwatch_event_rule\.recording_worker_(scan|stopped)\[0\]$/, (m) => `rw:${m[1] === 'scan' ? 'Scan' : 'TaskStopped'}Rule`],
  [/^aws_lambda_permission\.recording_worker\["(scan|stopped)"\]$/, (m) => `rw:${m[1] === 'scan' ? 'Scan' : 'TaskStopped'}RulePermission`],
];

/** Terraform addresses of the Frontend layer, by the names the CDK side gives them (fe:<logical id>). */
const squash = (k) => k.replace(/-/g, '');
const HELPER_IDS = { 'db-users': 'DbUsers', 'smtp-password': 'Smtp', 'greenlight-setup': 'GreenlightSetup' };
const RULE_IDS = { 'scalelite-blocked': 'ScaleliteBlocked', scalelite: 'Scalelite', greenlight: 'Greenlight' };
const HOST_IDS = { greenlight: 'Greenlight', scalelite: 'Scalelite', bbb: 'BbbHosts' };
const TF_FRONTEND_NAMES = [
  [/^aws_acm_certificate\.this$/, () => 'Certificate'],
  [/^aws_acm_certificate\.bbb_hosts$/, () => 'BbbHostsCertificate'],
  [/^aws_sesv2_email_identity\.this$/, () => 'MailIdentity'],
  [/^aws_lb\.(public|internal)$/, (m) => (m[1] === 'public' ? 'Alb' : 'InternalAlb')],
  [/^aws_lb_listener\.(https|http|internal_https)$/, (m) => ({ https: 'AlbHttps', http: 'AlbHttp', internal_https: 'InternalAlbHttps' }[m[1]])],
  [/^aws_lb_listener_certificate\.bbb_hosts\["(public|internal)"\]$/, (m) => `${m[1] === 'public' ? 'Alb' : 'InternalAlb'}HttpsBbbHosts1`],
  [/^aws_lb_listener_rule\.this\["(public|internal)\/([\w-]+)"\]$/, (m) => `${m[1] === 'public' ? 'Alb' : 'InternalAlb'}Https${RULE_IDS[m[2]]}Rule`],
  [/^aws_route53_record\.public\["(\w+)"\]$/, (m) => `Record${HOST_IDS[m[1]]}`],
  [/^aws_route53_zone\.private\["(\w+)"\]$/, (m) => `PrivateZone${HOST_IDS[m[1]]}`],
  [/^aws_route53_record\.private_(\w+)$/, (m) => `PrivateRecord${HOST_IDS[m[1]]}`],
  [/^aws_iam_role\.(task|execution)\["([\w-]+)"\]$/, (m) => `${squash(m[2])}${m[1] === 'task' ? 'Task' : 'Execution'}Role`],
  [/^aws_iam_role_policy\.(task|execution)\["([\w-]+)"\]$/, (m) => `${squash(m[2])}${m[1] === 'task' ? 'Task' : 'Execution'}RoleDefaultPolicy`],
  [/^aws_ecs_task_definition\.service\["([\w-]+)"\]$/, (m) => `${squash(m[1])}TaskDefinition`],
  [/^aws_ecs_task_definition\.setup(\[0\])?$/, () => 'greenlightsetupTaskDefinition'],
  [/^aws_ecs_service\.scalelite\["([\w-]+)"\]$/, (m) => `${squash(m[1])}Service`],
  [/^aws_ecs_service\.(nginx|greenlight)(\[0\])?$/, (m) => (m[1] === 'nginx' ? 'scalelitenginxService' : 'greenlightService')],
  [/^aws_lb_target_group\.this\["([\w-]+)"\]$/, (m) => `Target${squash(m[1])}`],
  [/^aws_iam_role\.helper\["([\w-]+)"\]$/, (m) => `${HELPER_IDS[m[1]]}HelperRole`],
  [/^aws_iam_role_policy\.helper\["([\w-]+)"\]$/, (m) => `${HELPER_IDS[m[1]]}HelperRoleDefaultPolicy`],
  [/^aws_lambda_function\.helper\["([\w-]+)"\]$/, (m) => `${HELPER_IDS[m[1]]}HelperFunction`],
  [/^aws_lambda_function_event_invoke_config\.helper\["([\w-]+)"\]$/, (m) => `${HELPER_IDS[m[1]]}HelperFunctionEventInvokeConfig`],
  [/^aws_lambda_invocation\.(db_users|smtp|greenlight_setup)(\[0\])?$/, (m) => ({ db_users: 'DbUsersHelperUsers', smtp: 'SmtpHelperCredentials', greenlight_setup: 'GreenlightSetupHelperRun' }[m[1]])],
  [/^aws_iam_group\.smtp$/, () => 'SmtpSendingGroup'],
  [/^aws_iam_group_policy\.smtp$/, () => 'SmtpSendingGroupDefaultPolicy'],
  [/^aws_iam_user\.smtp$/, () => 'SmtpSendingUser'],
  [/^aws_secretsmanager_secret\.smtp$/, () => 'SmtpSecret'],
  [/^aws_secretsmanager_secret\.admin$/, () => 'GreenlightAdmin'],
  // Platform eks (landing E05, cdk/lib/frontend-eks.ts): Pod Identity roles and associations, the EFS CSI role, the three applier calls.
  [/^aws_iam_role\.pod\["([\w-]+)"\]$/, (m) => `PodRole${squash(m[1])}`],
  [/^aws_iam_role_policy\.pod\["([\w-]+)"\]$/, (m) => `PodRole${squash(m[1])}DefaultPolicy`],
  [/^aws_eks_pod_identity_association\.this\["([\w-]+)"\]$/, (m) => `PodIdentity${squash(m[1])}`],
  [/^aws_iam_role\.efs_csi\[0\]$/, () => 'EfsCsiRole'],
  [/^aws_iam_role_policy\.efs_csi\[0\]$/, () => 'EfsCsiRoleDefaultPolicy'],
  // Landing E09 (frontend-eks.ts containerLogs): the Pod Identity of the add-on amazon-cloudwatch-observability.
  [/^aws_iam_role\.observability\[0\]$/, () => 'ObservabilityRole'],
  [/^aws_iam_role_policy\.observability\[0\]$/, () => 'ObservabilityRoleDefaultPolicy'],
  [/^aws_lambda_invocation\.k8s_(frontend|setup|greenlight)\[0\]$/, (m) => `K8sApply${m[1][0].toUpperCase()}${m[1].slice(1)}`],
];

/** Terraform addresses of the Scaler layer, by the names the CDK side gives them (sc:<logical id>). */
const FUNCTION_IDS = { scaler: 'Scaler', probe: 'Probe', 'retention-probe': 'RetentionProbe', retention_probe: 'RetentionProbe', 'recording-files': 'RecordingFiles', recording_files: 'RecordingFiles', retention: 'Retention' };
const ALARM_IDS = { errors: 'ScalerErrors', 'heartbeat-missing': 'HeartbeatMissing', 'probe-errors': 'ProbeErrors', 'drain-too-long': 'DrainTooLong', 'generation-empty': 'GenerationEmpty', 'start-failed': 'StartFailed', 'retention-errors': 'RetentionErrors', 'retention-missing': 'RetentionMissing', 'probe-throttles': 'ProbeThrottles', 'host-too-old': 'HostTooOld', 'own-hosts-drift': 'OwnHostsDrift', 'recording-dead-letters': 'RecordingDeadLetters', 'recording-queue-age': 'RecordingQueueAge', 'recording-queued-stale': 'RecordingQueuedStale', 'recording-handoff-failed': 'RecordingHandoffFailed', 'recording-hold-expired': 'RecordingHoldExpired', 'recording-handoff-slow': 'RecordingHandoffSlow', 'recording-scan-missing': 'RecordingScanMissing' };
/** An alarm of operations.ts, Ops<key in PascalCase> on both sides. */
const opsId = (key) => `Ops${key.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('')}`;
const TF_SCALER_NAMES = [
  [/^aws_iam_role\.function\["([\w-]+)"\]$/, (m) => `${FUNCTION_IDS[m[1]]}Role`],
  [/^aws_iam_role_policy\.(scaler|probe|retention_probe|recording_files|retention)(\[0\])?$/, (m) => `${FUNCTION_IDS[m[1]]}RoleDefaultPolicy`],
  [/^aws_lambda_function\.(scaler|probe|retention_probe|recording_files|retention)(\[0\])?$/, (m) => FUNCTION_IDS[m[1]]],
  [/^aws_lambda_function_event_invoke_config\.(scaler|retention)(\[0\])?$/, (m) => `${FUNCTION_IDS[m[1]]}EventInvokeConfig`],
  [/^aws_sns_topic\.this$/, () => 'Topic'],
  [/^aws_sns_topic_policy\.this$/, () => 'TopicPolicy'],
  [/^aws_sns_topic_subscription\.email$/, () => 'TopicSubscription'],
  [/^aws_scheduler_schedule_group\.this$/, () => 'ScheduleGroup'],
  [/^aws_iam_role\.schedule$/, () => 'ScheduleRole'],
  [/^aws_iam_role_policy\.schedule$/, () => 'ScheduleRoleDefaultPolicy'],
  [/^aws_scheduler_schedule\.scaler$/, () => 'Schedule'],
  [/^aws_iam_role\.retention_schedule\[0\]$/, () => 'RetentionScheduleRole'],
  [/^aws_iam_role_policy\.retention_schedule\[0\]$/, () => 'RetentionScheduleRoleDefaultPolicy'],
  [/^aws_scheduler_schedule\.retention\[0\]$/, () => 'RetentionSchedule'],
  [/^aws_cloudwatch_event_rule\.lifecycle$/, () => 'LifecycleRule'],
  [/^aws_lambda_permission\.lifecycle$/, () => 'LifecycleRulePermission'],
  [/^aws_cloudwatch_event_rule\.instance_state$/, () => 'InstanceStateRule'],
  [/^aws_lambda_permission\.instance_state$/, () => 'InstanceStateRulePermission'],
  [/^aws_cloudwatch_metric_alarm\.this\["([\w-]+)"\]$/, (m) => ALARM_IDS[m[1]]],
  [/^aws_cloudwatch_metric_alarm\.ops\["([\w-]+)"\]$/, (m) => opsId(m[1])],
  [/^aws_cloudwatch_dashboard\.this$/, () => 'Dashboard'],
];

/**
 * The Registry stack of a variant built in this process, as cdk/lib/app.ts builds it (same id, props and app tags), for
 * what no template holds: per image key the reference (image()) and the statements of a pull grant (grantPull()) on a
 * role of another stack, and the stack's synth warnings. Returns its template and those facts.
 */
function cdkInProcess(variant) {
  const req = createRequire(path.join(ROOT, 'cdk', 'package.json'));
  const tsx = req('tsx/cjs/api');
  const lib = (f) => tsx.require(path.join(ROOT, 'cdk', 'lib', f), import.meta.url);
  const { App, Stack, Tags } = req('aws-cdk-lib');
  const iam = req('aws-cdk-lib/aws-iam');
  const { loadConfig, PROJECT_TAG } = lib('config.ts');
  const { LAYERS, stackName } = lib('app.ts');
  const { UNTAGGED_IN_TEMPLATE } = lib('checks.ts');
  const { RegistryStack } = lib('registry-stack.ts');
  const { loadImageLock, lockEntries } = lib('upstream-image.ts');
  const cfg = loadConfig(variant.name, path.join(ROOT, variant.dir));
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-cdk-'));
  try {
    const app = new App({ context: JSON.parse(fs.readFileSync(path.join(ROOT, 'cdk', 'cdk.json'), 'utf8')).context, analyticsReporting: true, outdir });
    const env = { account: cfg.account, region: cfg.region };
    const tags = { project: PROJECT_TAG, stage: cfg.stage, owner: cfg.tags.owner };
    const registry = new RegistryStack(app, stackName(cfg, 'Registry'), { env, tags, description: `${PROJECT_TAG} ${cfg.stage}: ${LAYERS.Registry}`, config: cfg });
    for (const [key, value] of Object.entries(tags)) Tags.of(app).add(key, value, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
    // A CloudFormation string as text: Fn::Join joined, the pseudo parameters of eu-central-1 put in.
    const PSEUDO = { 'AWS::URLSuffix': 'amazonaws.com', 'AWS::Partition': 'aws', 'AWS::Region': cfg.region, 'AWS::AccountId': cfg.account };
    const text = (v) => (typeof v === 'string' ? v : v?.['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : PSEUDO[v?.Ref] ?? `{unresolved ${JSON.stringify(v)}}`);
    const consumer = new Stack(app, 'ParityConsumer', { env });
    const facts = [];
    // Every image by its label: a shared image by key, one of a host image set as <set>/<key>, as the
    // Terraform output images.by_key of modules/config names them.
    // Collabora's image only with collabora.enabled, as RegistryStack and the Terraform root module filter it (landing S1-04).
    for (const { label, key, set } of lockEntries(loadImageLock()).filter((e) => e.key !== 'collabora' || cfg.collabora?.enabled === true)) {
      facts.push(`image ${label} ${text(registry.resolve(registry.image(key, set)))}`);
      const role = new iam.Role(consumer, `Role-${label.replace(/[^A-Za-z0-9]/g, '-')}`, { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
      const statements = registry.grantPull(role, [key], set).principalStatements.map((st) => consumer.resolve(st.toStatementJson()));
      facts.push(`pull ${label} ${statements.map((st) => `${list(st.Action).sort().join(',')} on ${list(st.Resource).map(text).sort().join(',')}`).sort().join(' + ') || 'none'}`);
    }
    // synth prints the stack's warnings as a report; they are facts here, not output.
    const { log, error, warn } = console;
    let assembly;
    try {
      console.log = console.error = console.warn = () => {};
      assembly = app.synth();
    } finally {
      Object.assign(console, { log, error, warn });
    }
    const artifact = assembly.getStackByName(registry.stackName);
    for (const m of artifact.messages.filter((x) => x.level === 'warning')) facts.push(`warning ${String(m.entry.data).replace(/\s*\[ack: [^\]]+\]$/, '')}`);
    return { template: artifact.template, facts };
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}

/** The templates of the variant's layers: from cdk/cdk.out, or the in-process Registry template of a variant without one. */
function cdkTemplates(variant, inProcess) {
  const out = path.join(ROOT, 'cdk', 'cdk.out');
  const read = (layer) => {
    const file = path.join(out, `Bbb-${CONFIG_NAME}-${layer}.template.json`);
    if (!fs.existsSync(file)) throw new Error(`${path.relative(ROOT, file)} is missing; run: cd cdk && npx cdk synth -c config=${CONFIG_NAME} --quiet`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const layer = (l) => l[0].toUpperCase() + l.slice(1);
  if (variant.app) return Object.fromEntries(variant.layers.map((l) => [l, inProcess.templates[l]]));
  return Object.fromEntries(variant.layers.map((l) => [l, variant.cdkOut ? read(layer(l)) : inProcess.template]));
}

/**
 * The whole CDK app of a variant built in this process (as cdk/lib/app.ts builds it), for a variant without cdk.out:
 * every stack's template, and the SHA-256 of each file asset. With secondSet, the image lock of cdk/test/media.test.ts.
 */
function cdkAppInProcess(variant) {
  const req = createRequire(path.join(ROOT, 'cdk', 'package.json'));
  const tsx = req('tsx/cjs/api');
  const lib = (f) => tsx.require(path.join(ROOT, 'cdk', 'lib', f), import.meta.url);
  const { App } = req('aws-cdk-lib');
  const { buildApp } = lib('app.ts');
  const { parseConfig } = lib('config.ts');
  const { loadImageLock } = lib('upstream-image.ts');
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, variant.dir, `${variant.name}.json`), 'utf8'));
  const base = loadImageLock();
  const imageLock = variant.secondSet ? { ...base, sets: { ...base.sets, 'bbb-test': secondSet(base, base.generations.g1) }, generations: { ...base.generations, g2: 'bbb-test' } } : base;
  const config = parseConfig(variant.name, raw, Object.keys(imageLock.generations));
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-app-'));
  try {
    const context = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'cdk', 'cdk.json'), 'utf8')).context, ...(variant.eks ? { eksPreview: 'true' } : {}) };
    const app = new App({ context, analyticsReporting: true, outdir });
    buildApp(app, config, { imageLock });
    const { log, error, warn } = console;
    let assembly;
    try {
      console.log = console.error = console.warn = () => {};
      assembly = app.synth();
    } finally {
      Object.assign(console, { log, error, warn });
    }
    const layers = variant.eks ? ['Network', 'Data', 'Registry', 'Cluster', 'Frontend', 'Media'] : ['Network', 'Data', 'Registry', 'Cluster', 'Frontend', 'Media', 'Scaler'];
    const templates = Object.fromEntries(layers.map((l) => [l.toLowerCase(), assembly.getStackByName(`Bbb-${variant.name}-${l}`).template]));
    return { templates, assets: assetHashes(outdir), facts: [] };
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}

/** S3 key of a file asset -> SHA-256 of the file in a cloud assembly directory. */
function assetHashes(dir) {
  return Object.fromEntries(fs.readdirSync(dir).filter((f) => /^asset\.[0-9a-f]+\.zip$/.test(f))
    .map((f) => [`${f.slice(6)}`, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));
}

/**
 * Platform eks (landing E04): the applier's Manifests, a JSON list in a string, one fact per manifest with every leaf
 * resolved by `leaf`; the input keeps only their number.
 */
function manifestFacts(n, input, leaf) {
  const walk = (v) => (Array.isArray(v) ? v.map(walk) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : leaf(v));
  const list = JSON.parse(input.Manifests);
  input.Manifests = `${list.length} manifests`;
  // Landing E11: the call's own target groups, a JSON list in a string as well, each by the name it refers to (sorted:
  // the CDK app lists them in slot order, Terraform in the key order of its map).
  if (typeof input.TargetGroups === 'string') input.TargetGroups = JSON.parse(input.TargetGroups).map(leaf).sort();
  return list.map((m) => `${n} manifest ${m.kind} ${m.metadata.namespace ? `${m.metadata.namespace}/` : ''}${m.metadata.name} ${json(walk(m))}`);
}

function cdkFacts(stacks, inProcess, others = {}, assets = {}) {
  // Every stack's exports, with the layer that exports each (Bbb-<stage>-<Layer>:...); `others`: the templates of the
  // layers a variant does not compare, for the references into them.
  const all = { ...others, ...stacks };
  const exports = Object.fromEntries(Object.values(all).flatMap((t) => Object.values(t.Outputs ?? {}))
    .filter((o) => o.Export).map((o) => [o.Export.Name, o.Value]));
  const exporter = (n) => n.match(/^Bbb-[^:]+?-(\w+):/)[1].toLowerCase();
  const resource = (stack, id) => all[stack]?.Resources[id];
  const name = (stack, id) => {
    const r = resource(stack, id);
    if (r?.Type === 'AWS::Logs::LogGroup') return `logGroup:${r.Properties.LogGroupName}`;
    // A metric filter by its log group and metric (landing S1-06f: HandoffFailures of a generation's base log group).
    if (r?.Type === 'AWS::Logs::MetricFilter') return `metricFilter:${resource(stack, r.Properties.LogGroupName.Ref).Properties.LogGroupName}:${r.Properties.MetricTransformations.map((m) => m.MetricName).join(',')}`;
    if (r?.Type === 'AWS::EFS::AccessPoint') return `accessPoint:${r.Properties.RootDirectory.Path}`;
    if (r?.Type === 'AWS::EKS::Addon') return `addon:${r.Properties.AddonName}`;
    if (CDK_TYPE_NAMES[r?.Type]) return CDK_TYPE_NAMES[r.Type];
    // A Frontend resource by its logical id without the hash, fe:<id>.
    if (stack === 'frontend') return `fe:${id.replace(/[0-9A-F]{8}$/, '')}`;
    // A Scaler resource likewise, sc:<id>; the subscription's and the rule's permission's ids carry the
    // address and the stack name.
    if (stack === 'scaler') return r?.Type === 'AWS::SNS::Subscription' ? 'sc:TopicSubscription' : r?.Type === 'AWS::Lambda::Permission' ? `sc:${id.match(/^(\w+?Rule)/)?.[1] ?? id}Permission` : `sc:${id.replace(/[0-9A-F]{8}$/, '')}`;
    for (const [re, f] of CDK_NAMES) {
      const m = id.match(re);
      if (m && f(m)) return f(m);
    }
    return `cdk:${id}`;
  };
  /** The canonical name a value refers to, or the value itself. */
  const ref = (stack, v) => {
    if (v?.Ref === 'AWS::Region') return config.region;
    if (v?.Ref === 'AWS::Partition') return 'aws';
    if (v?.Ref === 'AWS::URLSuffix') return 'amazonaws.com';
    if (v?.Ref === 'AWS::AccountId') return config.account;
    if (v?.Ref) return name(stack, v.Ref);
    // Landing F1: an ssm dynamic reference to a parameter of this app is the value the parameter holds (the cluster's
    // CA data, which another layer reads from the Cluster layer's parameter instead of an export).
    const param = typeof v === 'string' && v.match(/^\{\{resolve:ssm:([\w./-]+)\}\}$/)?.[1];
    if (param) {
      for (const [layer, t] of Object.entries(all)) {
        const held = Object.values(t.Resources).find((x) => x.Type === 'AWS::SSM::Parameter' && x.Properties.Name === param);
        if (held) return ref(layer, held.Properties.Value);
      }
    }
    // A custom resource's attribute keeps its name (the deploy helpers' versions).
    if (v?.['Fn::GetAtt']) return resource(stack, v['Fn::GetAtt'][0])?.Type?.startsWith('Custom::') ? `${name(stack, v['Fn::GetAtt'][0])}.${v['Fn::GetAtt'][1]}` : name(stack, v['Fn::GetAtt'][0]);
    if (v?.['Fn::ImportValue']) return ref(exporter(v['Fn::ImportValue']), exports[v['Fn::ImportValue']]);
    if (v?.['Fn::Join']) {
      // A custom resource's attribute is already <name>.<attribute> (ref); landing E05 joins them into the manifests.
      const part = (p) => { const s = ref(stack, p); const attr = p['Fn::GetAtt'] ? `.${p['Fn::GetAtt'][1]}` : ''; return `{${s.endsWith(attr) ? s : `${s}${attr}`}}`; };
      const joined = v['Fn::Join'][1].map((p) => (typeof p === 'string' || p?.Ref?.startsWith('AWS::') ? ref(stack, p) : part(p))).join(v['Fn::Join'][0]);
      // An access point's ARN built from its id (the EFS condition of a task role) is the access point itself.
      // So is an Aurora cluster's ARN built from its identifier (the db-users helper).
      return joined.match(/^arn:aws:elasticfilesystem:[^:]+:\d+:access-point\/\{(accessPoint:[^}]+)\}$/)?.[1]
        ?? joined.match(/^arn:aws:rds:[^:]+:\d+:cluster:\{([^}]+)\}$/)?.[1] ?? joined;
    }
    return v;
  };
  /** A secret's value: generated by Secrets Manager, or a template of dynamic references. */
  const dynamic = (s) => (typeof s === 'string' ? s.replace(/\{\{resolve:secretsmanager:\{(secret:[\w.]+)\}:SecretString:::\}\}/g, '{$1}') : s);
  const facts = [];
  for (const [layer, t] of Object.entries(stacks)) {
    const counts = {};
    for (const [id, r] of Object.entries(t.Resources)) {
      if (CDK_FOLDED.includes(r.Type)) continue;
      const type = r.Type === 'AWS::IAM::Policy' && r.Properties.Groups ? 'AWS::IAM::Policy(group)' : r.Type;
      if (!TYPES[type]) facts.push(`count ${layer} cdk-only ${type}`);
      counts[TYPES[type]] = (counts[TYPES[type]] ?? 0) + 1;
      if (r.Type === 'AWS::IAM::Role') counts.aws_iam_role_policy = (counts.aws_iam_role_policy ?? 0) + (r.Properties.Policies?.length ?? 0);
      const tags = r.Properties?.Tags ?? r.Properties?.FileSystemTags ?? r.Properties?.AccessPointTags;
      if (tags === undefined ? MUST_TAG.includes(r.Type) : !tagged(Object.fromEntries((Array.isArray(tags) ? tags : Object.entries(tags).map(([Key, Value]) => ({ Key, Value }))).map((x) => [x.Key, x.Value])))) {
        facts.push(`untagged ${layer} ${name(layer, id)}`);
      }
    }
    for (const type of new Set(Object.values(TYPES))) facts.push(`count ${layer} ${type}=${counts[type] ?? 0}`);
  }
  facts.push('tags project, stage and owner on every resource that takes tags');
  const of = (stack, type) => Object.entries(stacks[stack].Resources).filter(([, r]) => r.Type === type);
  const removal = (r) => (r.DeletionPolicy === 'Retain' ? 'retain' : 'delete');

  // Registry
  if (stacks.registry) {
    const R = (type) => of('registry', type);
    const kms = (e) => (e?.EncryptionType === 'KMS' ? e.KmsKey ?? 'aws/ecr' : 'none');
    for (const [, r] of R('AWS::ECR::Repository')) {
      const p = r.Properties;
      facts.push(`repository ${p.RepositoryName} mutability=${p.ImageTagMutability} scanOnPush=${p.ImageScanningConfiguration?.ScanOnPush} encryption=${p.EncryptionConfiguration?.EncryptionType} kms=${kms(p.EncryptionConfiguration)} emptyOnDelete=${p.EmptyOnDelete} removal=${removal(r)} lifecycle=${p.LifecyclePolicy ? json(JSON.parse(p.LifecyclePolicy.LifecyclePolicyText)) : 'none'} policy=${p.RepositoryPolicyText ? json(p.RepositoryPolicyText) : 'none'}`);
    }
    for (const [, r] of R('AWS::ECR::PullThroughCacheRule')) {
      const p = r.Properties;
      facts.push(`cacheRule ${p.EcrRepositoryPrefix} url=${p.UpstreamRegistryUrl} credential=${p.CredentialArn ?? 'none'} role=${p.CustomRoleArn ?? 'none'} upstreamPrefix=${p.UpstreamRepositoryPrefix ?? 'none'}`);
      facts.push(`cacheRule ${p.EcrRepositoryPrefix} upstreamRegistry=${p.UpstreamRegistry}`);
    }
    for (const [, r] of R('AWS::ECR::RepositoryCreationTemplate')) {
      const p = r.Properties;
      const tags = json(Object.fromEntries((p.ResourceTags ?? []).map((x) => [x.Key, x.Value])));
      facts.push(`template ${p.Prefix} appliedFor=${[...p.AppliedFor].sort().join(',')} mutability=${p.ImageTagMutability} encryption=${p.EncryptionConfiguration?.EncryptionType} kms=${kms(p.EncryptionConfiguration)} lifecycle=${p.LifecyclePolicy ? json(JSON.parse(p.LifecyclePolicy)) : 'none'} policy=${p.RepositoryPolicy ? json(JSON.parse(p.RepositoryPolicy)) : 'none'} tags=${tags} role=${ref('registry', p.CustomRoleArn)} "${p.Description}"`);
    }
    for (const [id, r] of R('AWS::IAM::Role')) {
      const p = r.Properties;
      facts.push(`${name('registry', id)} managed=${list(p.ManagedPolicyArns).join(',') || 'none'} "${p.Description}"`);
      for (const st of p.AssumeRolePolicyDocument.Statement) facts.push(`${name('registry', id)} trust ${statement(st, (x) => x)}`);
      for (const pol of p.Policies ?? []) for (const st of pol.PolicyDocument.Statement) facts.push(`${name('registry', id)} policy ${pol.PolicyName} ${statement(st, (x) => ref('registry', x))}`);
    }
    facts.push(...inProcess.facts);
    facts.push(`inputs registry<-${['config', ...imports(stacks.registry)].join(',')}`);
  }

  // Cluster and Media: the facts of cdk/test/app.test.ts (Cluster) and cdk/test/turn.test.ts (TURN),
  // the stage key only through Secrets Manager for its own secrets on every execution role, and the resources' own
  // settings. References are resolved to the resource
  // they name; policy names are left out (CloudFormation names a role's default policy after its construct path).
  for (const layer of ['cluster', 'frontend', 'media', 'scaler'].filter((l) => stacks[l])) {
    const R = (type) => of(layer, type);
    const r = (x) => ref(layer, x);
    const n = (id) => name(layer, id);
    // What a resource waits for, without the roles and policies CDK adds by itself (a role before its user).
    const after = (x) => list(x.DependsOn).filter((d) => !/^AWS::IAM::(Role|Policy)$/.test(resource(layer, d)?.Type)).map(n).sort().join(',') || 'none';
    for (const [id, x] of Object.entries(stacks[layer].Resources)) {
      // Tags as a list of Key and Value, or as a map (AWS::SSM::Parameter, landing F1).
      const tags = x.Properties?.Tags ?? [];
      const extra = Object.fromEntries((Array.isArray(tags) ? tags : Object.entries(tags).map(([Key, Value]) => ({ Key, Value }))).filter((t) => !(t.Key in TAGS) && t.Key !== 'Name').map((t) => [t.Key, t.Value]));
      if (Object.keys(extra).length) facts.push(`tag ${n(id)} ${json(extra)}`);
    }
    for (const [id, g] of R('AWS::Logs::LogGroup')) facts.push(`${n(id)} retention=${g.Properties.RetentionInDays} kms=${r(g.Properties.KmsKeyId)} removal=${removal(g)}`);
    for (const [id, f] of R('AWS::Logs::MetricFilter')) {
      const metrics = f.Properties.MetricTransformations.map((m) => ({ namespace: m.MetricNamespace, name: m.MetricName, value: m.MetricValue, dimensions: Object.fromEntries((m.Dimensions ?? []).map((d) => [d.Key, d.Value])) }));
      facts.push(`${n(id)} logGroup=${r(f.Properties.LogGroupName)} pattern=${f.Properties.FilterPattern} metrics=${json(metrics)}`);
    }
    for (const [id, c] of R('AWS::ECS::Cluster')) {
      const p = c.Properties;
      const exec = p.Configuration?.ExecuteCommandConfiguration;
      facts.push(`${n(id)} name=${p.ClusterName} settings=${json(Object.fromEntries((p.ClusterSettings ?? []).map((s) => [s.Name, s.Value])))} exec=${exec ? `${r(exec.KmsKeyId)}/${exec.Logging}` : 'none'} after=${list(c.DependsOn).map(n).sort().join(',') || 'none'}`);
    }
    for (const [id, c] of R('AWS::ECS::ClusterCapacityProviderAssociations')) {
      const p = c.Properties;
      facts.push(`${n(id)} cluster=${r(p.Cluster)} providers=${[...p.CapacityProviders].sort().join(',')} default=${p.DefaultCapacityProviderStrategy.map((s) => `${s.CapacityProvider}:${s.Weight}:${s.Base ?? 0}`).join(',')} after=${list(c.DependsOn).map(n).sort().join(',') || 'none'}`);
    }
    for (const [id, x] of R('AWS::ServiceDiscovery::PrivateDnsNamespace')) facts.push(`${n(id)} name=${x.Properties.Name} vpc=${r(x.Properties.Vpc)} "${x.Properties.Description}" after=${list(x.DependsOn).map(n).sort().join(',') || 'none'}`);
    // Platform eks (landings E02, E04): the cluster, its access entries and the Kubernetes objects of the applier.
    for (const [id, c] of R('AWS::EKS::Cluster')) {
      const p = c.Properties;
      const v = p.ResourcesVpcConfig;
      facts.push(`${n(id)} name=${p.Name} version=${p.Version} role=${r(p.RoleArn)} subnets=${v.SubnetIds.map(r).sort().join(',')} groups=${v.SecurityGroupIds.map(r).sort().join(',')} public=${v.EndpointPublicAccess} private=${v.EndpointPrivateAccess} publicCidrs=${list(v.PublicAccessCidrs).join(',') || 'none'}`);
      facts.push(`${n(id)} auth=${p.AccessConfig.AuthenticationMode} creatorAdmin=${p.AccessConfig.BootstrapClusterCreatorAdminPermissions} selfManagedAddons=${p.BootstrapSelfManagedAddons} compute=${p.ComputeConfig.Enabled} nodePools=${json(p.ComputeConfig.NodePools)} nodeRole=${p.ComputeConfig.NodeRoleArn ?? 'none'} loadBalancing=${p.KubernetesNetworkConfig.ElasticLoadBalancing.Enabled} blockStorage=${p.StorageConfig.BlockStorage.Enabled}`);
      facts.push(`${n(id)} encryption=${p.EncryptionConfig.map((e) => `${r(e.Provider.KeyArn)}:${list(e.Resources).join('+')}`).join(',')} logs=${p.Logging.ClusterLogging.EnabledTypes.map((t) => t.Type).sort().join(',')} support=${p.UpgradePolicy.SupportType} after=${after(c)}`);
    }
    for (const [id, e] of R('AWS::EKS::AccessEntry')) {
      const p = e.Properties;
      facts.push(`${n(id)} cluster=${p.ClusterName} principal=${r(p.PrincipalArn)} type=${p.Type} policies=${list(p.AccessPolicies).map((a) => `${a.PolicyArn}@${a.AccessScope.Type}`).sort().join(',')} groups=${list(p.KubernetesGroups).join(',') || 'none'}`);
    }
    for (const [id, a] of R('AWS::EKS::Addon')) {
      const p = a.Properties;
      facts.push(`${n(id)} cluster=${p.ClusterName} version=${p.AddonVersion} resolve=${p.ResolveConflicts} preserve=${p.PreserveOnDelete} serviceAccountRole=${p.ServiceAccountRoleArn ?? 'none'} podIdentity=${list(p.PodIdentityAssociations).length} configuration=${p.ConfigurationValues ?? 'none'} after=${after(a)}`);
    }
    for (const [id, x] of R('AWS::IAM::Role')) {
      const p = x.Properties;
      facts.push(`${n(id)} managed=${list(p.ManagedPolicyArns).map((a) => deep(a, r)).sort().join(',') || 'none'} "${p.Description}"`);
      for (const st of p.AssumeRolePolicyDocument.Statement) facts.push(`${n(id)} trust ${statementDeep(st, r)}`);
      for (const pol of p.Policies ?? []) for (const st of pol.PolicyDocument.Statement) facts.push(`${n(id)} policy ${statementDeep(st, r)}`);
    }
    for (const [, x] of R('AWS::IAM::Policy')) {
      for (const owner of [...(x.Properties.Roles ?? []), ...(x.Properties.Groups ?? [])]) for (const st of x.Properties.PolicyDocument.Statement) facts.push(`${r(owner)} policy ${statementDeep(st, r)}`);
    }
    for (const [id, x] of R('AWS::IAM::InstanceProfile')) facts.push(`${n(id)} roles=${x.Properties.Roles.map(r).join(',')}`);
    for (const [id, x] of R('AWS::EC2::LaunchTemplate')) {
      const d = x.Properties.LaunchTemplateData;
      const ami = d.ImageId.match(/^\{\{resolve:ssm:(.+)\}\}$/);
      const atLaunch = d.ImageId.match(/^resolve:ssm:(.+)$/);
      facts.push(`${n(id)} ami=${ami ? `ssm:${ami[1]}` : atLaunch ? `ssm:${atLaunch[1]}` : d.ImageId} type=${d.InstanceType} profile=${r(d.IamInstanceProfile.Arn)} metadata=${d.MetadataOptions.HttpEndpoint}/${d.MetadataOptions.HttpTokens}/${d.MetadataOptions.HttpPutResponseHopLimit} monitoring=${d.Monitoring?.Enabled ?? 'none'}`);
      if (ami) facts.push(`${n(id)} ami resolved at deploy`);
      if (atLaunch) facts.push(`${n(id)} ami resolved at launch`);
      for (const b of d.BlockDeviceMappings) facts.push(`${n(id)} disk ${b.DeviceName} ${b.Ebs.VolumeSize} GiB ${b.Ebs.VolumeType} encrypted=${b.Ebs.Encrypted} deleteOnTermination=${b.Ebs.DeleteOnTermination} kms=${b.Ebs.KmsKeyId ?? 'aws/ebs'}`);
      for (const i of d.NetworkInterfaces) facts.push(`${n(id)} nic ${i.DeviceIndex} publicIp=${i.AssociatePublicIpAddress} groups=${i.Groups.map(r).sort().join(',')} deleteOnTermination=${i.DeleteOnTermination}`);
      for (const t of d.TagSpecifications) facts.push(`${n(id)} launches ${t.ResourceType} tagged ${json(Object.fromEntries(t.Tags.map((x) => [x.Key, x.Value])))}`);
      facts.push(`${n(id)} cloud-config sha256=${crypto.createHash('sha256').update(zlib.gunzipSync(Buffer.from(d.UserData, 'base64'))).digest('hex')}`);
    }
    for (const [id, x] of R('AWS::ElasticLoadBalancingV2::LoadBalancer')) {
      const p = x.Properties;
      facts.push(`${n(id)} type=${p.Type} scheme=${p.Scheme} ip=${p.IpAddressType} groups=${p.SecurityGroups.map(r).sort().join(',')} subnets=${p.Subnets.map(r).sort().join(',')} attributes=${json(Object.fromEntries(p.LoadBalancerAttributes.map((a) => [a.Key, a.Value])))}`);
    }
    for (const [id, x] of R('AWS::ElasticLoadBalancingV2::TargetGroup')) {
      const p = x.Properties;
      facts.push(`${n(id)} ${p.Protocol}:${p.Port} type=${p.TargetType} vpc=${r(p.VpcId)} attributes=${json(Object.fromEntries((p.TargetGroupAttributes ?? []).map((a) => [a.Key, a.Value])))} health=${p.HealthCheckProtocol}:${p.HealthCheckPort ?? 'traffic-port'}${p.HealthCheckPath ?? ''} every=${p.HealthCheckIntervalSeconds} timeout=${p.HealthCheckTimeoutSeconds ?? 'default'} healthy=${p.HealthyThresholdCount} unhealthy=${p.UnhealthyThresholdCount} codes=${p.Matcher?.HttpCode ?? 'default'}`);
    }
    // forward:<target group>, fixed-response:<code>:<type>:<body>, redirect:<protocol>:<port>:<code>.
    const action = (a) => (a.Type === 'fixed-response' ? `fixed-response:${a.FixedResponseConfig.StatusCode}:${a.FixedResponseConfig.ContentType}:${a.FixedResponseConfig.MessageBody}`
      : a.Type === 'redirect' ? `redirect:${a.RedirectConfig.Protocol}:${a.RedirectConfig.Port}:${a.RedirectConfig.StatusCode}` : `${a.Type}:${r(a.TargetGroupArn)}`);
    for (const [id, x] of R('AWS::ElasticLoadBalancingV2::Listener')) {
      const p = x.Properties;
      const attributes = p.ListenerAttributes ? ` attributes=${json(Object.fromEntries(p.ListenerAttributes.map((a) => [a.Key, a.Value])))}` : '';
      facts.push(`${n(id)} lb=${r(p.LoadBalancerArn)} ${p.Protocol}:${p.Port} certificates=${list(p.Certificates).map((c) => r(c.CertificateArn)).join(',') || 'none'} policy=${p.SslPolicy ?? 'none'} default=${p.DefaultActions.map(action).join(',')}${attributes}`);
    }
    for (const [id, x] of R('AWS::ElasticLoadBalancingV2::ListenerCertificate')) facts.push(`${n(id)} listener=${r(x.Properties.ListenerArn)} certificates=${x.Properties.Certificates.map((c) => r(c.CertificateArn)).sort().join(',')}`);
    for (const [id, x] of R('AWS::CertificateManager::Certificate')) {
      const p = x.Properties;
      facts.push(`${n(id)} domain=${p.DomainName} alternatives=${list(p.SubjectAlternativeNames).join(',') || 'none'} validation=${p.ValidationMethod} zone=${p.DomainValidationOptions.map((o) => `${o.DomainName}@${o.HostedZoneId}`).sort().join(',')} name=${p.Tags.find((t) => t.Key === 'Name')?.Value}`);
    }
    for (const [id, x] of R('AWS::Route53::RecordSet')) {
      const p = x.Properties;
      const a = p.AliasTarget;
      // A DKIM record of the mail identity (its name is an attribute of the identity): below, with the identity.
      if (typeof p.Name !== 'string') continue;
      facts.push(`${n(id)} zone=${r(p.HostedZoneId)} ${p.Type} ${p.Name.replace(/\.$/, '')} alias=${a ? `${r(a.DNSName)}@${r(a.HostedZoneId)} evaluate=${a.EvaluateTargetHealth ?? false}` : 'none'}`);
    }
    for (const [id, x] of R('AWS::AutoScaling::AutoScalingGroup')) {
      const p = x.Properties;
      const lt = p.LaunchTemplate;
      facts.push(`${n(id)} size=${p.MinSize}-${p.MaxSize} desired=${p.DesiredCapacity ?? 'none'} subnets=${p.VPCZoneIdentifier.map(r).sort().join(',')} health=${p.HealthCheckType}${p.HealthCheckType === 'ELB' ? `/grace=${p.HealthCheckGracePeriod}` : ''} template=${r(lt.LaunchTemplateId)}@${lt.Version?.['Fn::GetAtt']?.[1] === 'LatestVersionNumber' ? 'latest' : lt.Version} targetGroups=${list(p.TargetGroupARNs).map(r).sort().join(',')} protectFromScaleIn=${p.NewInstancesProtectedFromScaleIn ?? false}`);
      facts.push(`${n(id)} tags ${json(Object.fromEntries((p.Tags ?? []).map((t) => [t.Key, `${t.Value} propagate=${t.PropagateAtLaunch}`])))}`);
      for (const h of p.LifecycleHookSpecificationList ?? []) facts.push(`${n(id)} hook ${h.LifecycleHookName} ${h.LifecycleTransition} heartbeat=${h.HeartbeatTimeout} default=${h.DefaultResult}`);
      // How a new launch template reaches the instances (landing RC2B): an instance refresh, or none.
      const refresh = x.UpdatePolicy?.AutoScalingInstanceRefresh;
      const prefs = refresh?.Preferences ?? {};
      facts.push(`${n(id)} refresh=${refresh ? `${refresh.Strategy} healthy=${prefs.MinHealthyPercentage}-${prefs.MaxHealthyPercentage} warmup=${prefs.InstanceWarmup} skipMatching=${prefs.SkipMatching}` : 'none'}${x.UpdatePolicy && Object.keys(x.UpdatePolicy).some((k) => k !== 'AutoScalingInstanceRefresh') ? ` other=${json(x.UpdatePolicy)}` : ''}`);
      const pool = of(layer, 'AWS::AutoScaling::WarmPool').find(([, w]) => w.Properties.AutoScalingGroupName?.Ref === id)?.[1].Properties;
      facts.push(`${n(id)} warmPool=${pool ? `${pool.PoolState}:${pool.MinSize}:${pool.MaxGroupPreparedCapacity}` : 'none'}`);
      // CloudFormation names a group <stack>-<logical id>-<suffix>; the scaler's lifecycle rule matches a
      // slot group by that prefix.
      if (/^g\d+-\d+:/.test(n(id))) facts.push(`${n(id)} name prefix=Bbb-${CONFIG_NAME}-Media-`);
    }
    for (const [id, x] of R('AWS::ElasticLoadBalancingV2::ListenerRule')) {
      const p = x.Properties;
      const paths = p.Conditions.flatMap((c) => c.PathPatternConfig?.Values ?? []).sort();
      facts.push(`${n(id)} listener=${r(p.ListenerArn)} priority=${p.Priority} hosts=${p.Conditions.flatMap((c) => c.HostHeaderConfig?.Values ?? []).join(',')}${paths.length ? ` paths=${paths.join(',')}` : ''} actions=${p.Actions.map(action).join(',')}`);
    }
    for (const [id, x] of R('AWS::Lambda::Function')) {
      const p = x.Properties;
      facts.push(`${n(id)} runtime=${p.Runtime} architectures=${list(p.Architectures).join(',')} handler=${p.Handler} memory=${p.MemorySize} timeout=${p.Timeout} reserved=${p.ReservedConcurrentExecutions} role=${r(p.Role)} logGroup=${r(p.LoggingConfig?.LogGroup)} environment=${environment(deep(p.Environment?.Variables ?? {}, r))} "${p.Description}"`);
      // The functions inside the VPC and the recording files function's mount.
      const v = p.VpcConfig;
      facts.push(`${n(id)} vpc=${v ? `${v.SubnetIds.map(r).sort().join(',')}/${v.SecurityGroupIds.map(r).sort().join(',')}` : 'none'} fileSystems=${list(p.FileSystemConfigs).map((f) => `${r(f.Arn)}@${f.LocalMountPath}`).join(',') || 'none'}`);
      facts.push(`${n(id)} after=${list(x.DependsOn).map(n).sort().join(',') || 'none'}`);
      facts.push(`${n(id)} code sha256=${assets[p.Code.S3Key] ?? `{unknown asset ${p.Code.S3Key}}`}`);
    }
    for (const [id, x] of R('AWS::Lambda::EventInvokeConfig')) facts.push(`${n(id)} function=${r(x.Properties.FunctionName)} qualifier=${x.Properties.Qualifier} retries=${x.Properties.MaximumRetryAttempts} maxAge=${x.Properties.MaximumEventAgeInSeconds ?? 'none'}`);
    // The deploy helpers' calls: a CloudFormation custom resource here, aws_lambda_invocation there.
    for (const [id, x] of Object.entries(stacks[layer].Resources).filter(([, y]) => y.Type.startsWith('Custom::') && TYPES[y.Type])) {
      const { ServiceToken, ServiceTimeout: _t, ...input } = x.Properties;
      const resolved = deep(input, r);
      // Inside the joined text a reference is {name}; a whole string of one reference is that name, as in Terraform.
      if (x.Type === 'Custom::K8sApply') facts.push(...manifestFacts(n(id), resolved, (v) => (typeof v === 'string' ? v.match(/^\{([^{}"]+)\}$/)?.[1] ?? v : v)));
      // Landing E09 (E06b-verify Y05, E08m-verify T25): the role policies an applier call waits for, which after()
      // leaves out: its pods read their secrets with them.
      if (x.Type === 'Custom::K8sApply') facts.push(`${n(id)} after policies=${list(x.DependsOn).filter((d) => resource(layer, d)?.Type === 'AWS::IAM::Policy').map(n).sort().join(',') || 'none'}`);
      // Landing E12b: a generation's call says what it waits for in a fact of its own, so that a known difference in the
      // waiting (eks-retiring, WHOLE) leaves its input, with the generation's own target groups, compared.
      if (/^g\d+:K8sApply$/.test(n(id))) facts.push(`${n(id)} function=${r(ServiceToken)} input=${json(resolved)}`, `${n(id)} after=${after(x)}`);
      else facts.push(`${n(id)} function=${r(ServiceToken)} input=${json(resolved)} after=${after(x)}`);
      if (x.Type === 'Custom::GenerationGuard') facts.push(`${n(id)} on delete lets a teardown of the whole stack through`);
    }
    for (const [id, x] of R('AWS::ECS::TaskDefinition')) {
      const p = x.Properties;
      const volumes = (p.Volumes ?? []).map((v) => clean({ name: v.Name, host: v.Host?.SourcePath, efs: v.EFSVolumeConfiguration && {
        fileSystem: r(v.EFSVolumeConfiguration.FilesystemId), transit: v.EFSVolumeConfiguration.TransitEncryption,
        accessPoint: r(v.EFSVolumeConfiguration.AuthorizationConfig?.AccessPointId), iam: v.EFSVolumeConfiguration.AuthorizationConfig?.IAM } }));
      facts.push(`${n(id)} family=${p.Family} network=${p.NetworkMode} compatibilities=${list(p.RequiresCompatibilities).join(',')} execution=${r(p.ExecutionRoleArn)} task=${r(p.TaskRoleArn)} volumes=${json(volumes.sort((a, b) => a.name.localeCompare(b.name)))}`);
      if (list(p.RequiresCompatibilities).includes('FARGATE')) facts.push(`${n(id)} fargate cpu=${p.Cpu} memory=${p.Memory} platform=${p.RuntimePlatform?.CpuArchitecture}/${p.RuntimePlatform?.OperatingSystemFamily}`);
      for (const c of p.ContainerDefinitions) facts.push(`${n(id)} container ${c.Name} ${json(clean(camel(deep(c, r))))}`);
    }
    for (const [id, x] of R('AWS::ECS::Service')) {
      const p = x.Properties;
      facts.push(`${n(id)} cluster=${r(p.Cluster)} task=${r(p.TaskDefinition)} launch=${p.LaunchType} strategy=${p.SchedulingStrategy ?? 'REPLICA'} desired=${p.DesiredCount ?? 'none'} deployment=${p.DeploymentConfiguration.MinimumHealthyPercent}-${p.DeploymentConfiguration.MaximumPercent} exec=${p.EnableExecuteCommand} managedTags=${p.EnableECSManagedTags} propagate=${p.PropagateTags} placement=${json(camel(p.PlacementConstraints ?? []))} loadBalancers=${list(p.LoadBalancers).length}`);
      const vpc = p.NetworkConfiguration?.AwsvpcConfiguration;
      // A slot's services start after the stage's copy of default.pdf is stored (landing RC4; pinned in RC5).
      if (/^g\d+-\d+:/.test(n(id))) facts.push(`${n(id)} after stored default.pdf=${list(x.DependsOn).some((d) => resource(layer, d)?.Type === 'Custom::DefaultPresentation')}`);
      if (!vpc) continue;
      // Fargate services: capacity, network, load balancers, Service Connect, order.
      const sc = p.ServiceConnectConfiguration;
      const connect = sc && clean({ enabled: sc.Enabled, namespace: r(sc.Namespace), log: sc.LogConfiguration && { driver: sc.LogConfiguration.LogDriver, options: deep(sc.LogConfiguration.Options, r) },
        services: (sc.Services ?? []).map((v) => ({ port: v.PortName, discovery: v.DiscoveryName, aliases: v.ClientAliases.map((c) => `${c.DnsName}:${c.Port}`) })) });
      facts.push(`${n(id)} fargate platform=${p.PlatformVersion} providers=${p.CapacityProviderStrategy.map((c) => `${c.CapacityProvider}:${c.Weight}:${c.Base ?? 0}`).join(',')} circuitBreaker=${p.DeploymentConfiguration.DeploymentCircuitBreaker?.Enable}/${p.DeploymentConfiguration.DeploymentCircuitBreaker?.Rollback} grace=${p.HealthCheckGracePeriodSeconds ?? 'none'} subnets=${vpc.Subnets.map(r).sort().join(',')} groups=${vpc.SecurityGroups.map(r).sort().join(',')} publicIp=${vpc.AssignPublicIp} targets=${list(p.LoadBalancers).map((l) => `${l.ContainerName}:${l.ContainerPort}->${r(l.TargetGroupArn)}`).sort().join(',') || 'none'} serviceConnect=${connect ? json(connect) : 'none'}`);
      facts.push(`${n(id)} after=${after(x)}`);
    }
    if (layer === 'frontend') facts.push(...cdkFrontendFacts(stacks.frontend, r, n));
    if (layer === 'scaler') facts.push(...cdkScalerFacts(stacks.scaler, r, n));
    // The recording worker's queues, the event source mapping, its rules and their permissions (landing S1-06c).
    if (layer === 'media') {
      for (const [id, x] of R('AWS::SQS::Queue')) {
        const p = x.Properties;
        facts.push(`${n(id)} name=${p.QueueName} fifo=${p.FifoQueue ?? false} sse=${p.SqsManagedSseEnabled ?? false} kms=${p.KmsMasterKeyId ? r(p.KmsMasterKeyId) : 'none'} retention=${p.MessageRetentionPeriod} visibility=${p.VisibilityTimeout ?? 30} dedup=${p.ContentBasedDeduplication ?? false} redrive=${p.RedrivePolicy ? json(deep(p.RedrivePolicy, r)) : 'none'}`);
      }
      for (const [, x] of R('AWS::SQS::QueuePolicy')) for (const q of x.Properties.Queues) for (const st of x.Properties.PolicyDocument.Statement) facts.push(`${r(q)} queue policy ${statementDeep(st, r)}`);
      for (const [id, x] of R('AWS::Lambda::EventSourceMapping')) {
        const p = x.Properties;
        facts.push(`${n(id)} function=${r(p.FunctionName)} source=${r(p.EventSourceArn)} batch=${p.BatchSize} responses=${list(p.FunctionResponseTypes).join(',') || 'none'} maxConcurrency=${p.ScalingConfig?.MaximumConcurrency ?? 'none'}`);
      }
      for (const [id, x] of R('AWS::Events::Rule')) {
        const p = x.Properties;
        facts.push(`${n(id)} pattern=${p.EventPattern ? json(deep(p.EventPattern, r)) : 'none'} schedule=${p.ScheduleExpression ?? 'none'} bus=${p.EventBusName ?? 'default'} state=${p.State} "${p.Description}"`);
        for (const g of p.Targets) facts.push(`${n(id)} target ${g.Id} ${r(g.Arn)} retry=${g.RetryPolicy?.MaximumRetryAttempts}/${g.RetryPolicy?.MaximumEventAgeInSeconds} input=${g.Input ?? 'none'} role=${g.RoleArn ? r(g.RoleArn) : 'none'}`);
      }
      for (const [id, x] of R('AWS::Lambda::Permission')) {
        const p = x.Properties;
        facts.push(`${n(id)} ${p.Action} function=${r(p.FunctionName)} principal=${p.Principal} source=${r(p.SourceArn)} sourceAccount=${p.SourceAccount ?? 'none'}`);
      }
    }
    const t = stacks[layer];
    const registry = /:repository\/|\.dkr\.ecr\./.test(JSON.stringify(t)) ? ['registry'] : [];
    facts.push(`inputs ${layer}<-${['config', ...[...new Set([...imports(t), ...registry])].sort()].join(',')}`);
  }
  if (!stacks.network) return facts;

  // Network
  const vpc = of('network', 'AWS::EC2::VPC')[0][1].Properties;
  facts.push(`vpc cidr=${vpc.CidrBlock} dnsSupport=${vpc.EnableDnsSupport} dnsHostnames=${vpc.EnableDnsHostnames} tenancy=${vpc.InstanceTenancy}`);
  for (const [, a] of of('network', 'AWS::EC2::VPCGatewayAttachment')) facts.push(`igw attached=${ref('network', a.Properties.VpcId)}`);
  const tableOf = {};
  for (const [, a] of of('network', 'AWS::EC2::SubnetRouteTableAssociation')) {
    (tableOf[a.Properties.RouteTableId.Ref] ??= []).push(ref('network', a.Properties.SubnetId));
  }
  for (const [id, s] of of('network', 'AWS::EC2::Subnet')) {
    const p = s.Properties;
    const table = Object.keys(tableOf).find((t) => tableOf[t].includes(name('network', id)));
    const routes = of('network', 'AWS::EC2::Route').filter(([, r]) => r.Properties.RouteTableId.Ref === table)
      .map(([, r]) => `${r.Properties.DestinationCidrBlock}->${ref('network', r.Properties.GatewayId ?? r.Properties.NatGatewayId)}`).sort();
    facts.push(`${name('network', id)} az=${p.AvailabilityZone} cidr=${p.CidrBlock} mapPublicIpOnLaunch=${p.MapPublicIpOnLaunch} routeTable=${tableOf[table]?.join(',')} routes=${routes.join(',') || 'none'}`);
  }
  for (const [, e] of of('network', 'AWS::EC2::VPCEndpoint')) {
    const p = e.Properties;
    const r = (x) => ref('network', x);
    // Landing F13: an interface endpoint by its subnets, groups, private DNS and policy, a gateway endpoint by its route tables.
    if (p.VpcEndpointType === 'Interface') {
      facts.push(`endpoint ${r(p.ServiceName)} type=Interface vpc=${r(p.VpcId)} subnets=${p.SubnetIds.map(r).sort().join(',')} securityGroups=${p.SecurityGroupIds.map(r).sort().join(',')} privateDns=${p.PrivateDnsEnabled}`);
      for (const s of p.PolicyDocument?.Statement ?? []) facts.push(`endpoint ${r(p.ServiceName)} policy ${statementDeep(s, r)}`);
      if (!p.PolicyDocument) facts.push(`endpoint ${r(p.ServiceName)} policy none`);
    } else facts.push(`endpoint ${r(p.ServiceName)} type=${p.VpcEndpointType} vpc=${r(p.VpcId)} routeTablesOf=${p.RouteTableIds.map((t) => tableOf[t.Ref].join(',')).sort().join(',')}`);
  }
  for (const [id, l] of of('network', 'AWS::EC2::PrefixList')) {
    const p = l.Properties;
    facts.push(`prefixList ${name('network', id)} name=${p.PrefixListName} family=${p.AddressFamily} maxEntries=${p.MaxEntries} entries=${(p.Entries ?? []).map((e) => e.Cidr).join(',') || 'none'} removal=${removal(l)}`);
  }
  // vpcBlockPublicAccessExclusion: an exclusion by what it covers (a subnet or the VPC) and its mode.
  for (const [, x] of of('network', 'AWS::EC2::VPCBlockPublicAccessExclusion')) {
    const p = x.Properties;
    facts.push(`bpaExclusion subnet=${p.SubnetId ? ref('network', p.SubnetId) : 'none'} vpc=${p.VpcId ? ref('network', p.VpcId) : 'none'} mode=${p.InternetGatewayExclusionMode}`);
  }
  const peer = (p) => (p.CidrIp ? `cidr:${p.CidrIp}` : p.CidrIpv6 ? `cidr6:${p.CidrIpv6}`
    : ref('network', p.SourceSecurityGroupId ?? p.DestinationSecurityGroupId ?? p.SourcePrefixListId ?? p.DestinationPrefixListId));
  const egress = {};
  for (const [id, g] of of('network', 'AWS::EC2::SecurityGroup')) {
    const group = name('network', id).slice(3);
    facts.push(`group sg:${group} vpc=${ref('network', g.Properties.VpcId)} "${g.Properties.GroupDescription}"`);
    for (const i of g.Properties.SecurityGroupIngress ?? []) facts.push(rule('ingress', group, i.IpProtocol, i.FromPort, i.ToPort, peer(i), i.Description));
    // allowAllOutbound false and no rule: CDK writes the placeholder "Disallow all traffic"; no egress at all is AWS's allow-all.
    if (g.Properties.SecurityGroupEgress === undefined) egress[group] = ['all'];
    for (const e of g.Properties.SecurityGroupEgress ?? []) {
      if (e.CidrIp === '255.255.255.255/32' && e.IpProtocol === 'icmp' && e.FromPort === 252 && e.ToPort === 86) egress[group] ??= [];
      else (egress[group] ??= []).push(rule('egress', group, e.IpProtocol, e.FromPort, e.ToPort, peer(e), e.Description));
    }
  }
  for (const [, r] of of('network', 'AWS::EC2::SecurityGroupIngress')) facts.push(rule('ingress', ref('network', r.Properties.GroupId).slice(3), r.Properties.IpProtocol, r.Properties.FromPort, r.Properties.ToPort, peer(r.Properties), r.Properties.Description));
  for (const [, r] of of('network', 'AWS::EC2::SecurityGroupEgress')) {
    const group = ref('network', r.Properties.GroupId).slice(3);
    if (egress[group]?.[0] === 'all') egress[group] = [];
    (egress[group] ??= []).push(rule('egress', group, r.Properties.IpProtocol, r.Properties.FromPort, r.Properties.ToPort, peer(r.Properties), r.Properties.Description));
  }
  for (const [group, rules] of Object.entries(egress)) facts.push(...(rules.length ? rules.map((r) => (r === 'all' ? `egress sg:${group} all traffic` : r)) : [`egress sg:${group} none`]));

  // Data
  const D = (type) => of('data', type);
  const [[, key]] = D('AWS::KMS::Key');
  facts.push(`key rotation=${key.Properties.EnableKeyRotation} pendingWindowDays=${key.Properties.PendingWindowInDays} removal=${removal(key)} "${key.Properties.Description}"`);
  // A principal that is a role of the stack (platform eks: the EKS cluster role) by its name.
  const keyPrincipal = (p) => (p?.AWS?.['Fn::GetAtt'] ? { AWS: name('data', p.AWS['Fn::GetAtt'][0]) } : p);
  for (const s of key.Properties.KeyPolicy.Statement) facts.push(`key policy ${statement({ ...s, Principal: keyPrincipal(s.Principal) }, (x) => x)}`);
  for (const [, a] of D('AWS::KMS::Alias')) facts.push(`alias ${a.Properties.AliasName} -> ${ref('data', a.Properties.TargetKeyId)}`);
  for (const [id, g] of D('AWS::Logs::LogGroup')) facts.push(`${name('data', id)} retention=${g.Properties.RetentionInDays} kms=${ref('data', g.Properties.KmsKeyId)} removal=${removal(g)}`);
  for (const [, f] of D('AWS::EC2::FlowLog')) {
    const p = f.Properties;
    facts.push(`flowLog resource=${p.ResourceType.toLowerCase()}:${ref('data', p.ResourceId)} traffic=${p.TrafficType} maxAggregation=${p.MaxAggregationInterval} type=${p.LogDestinationType} destination=${ref('data', p.LogGroupName)} role=${ref('data', p.DeliverLogsPermissionArn)}`);
  }
  for (const [id, r] of D('AWS::IAM::Role')) for (const s of r.Properties.AssumeRolePolicyDocument.Statement) facts.push(`${name('data', id)} trust ${statement(s, (x) => x)}`);
  for (const [id, r] of D('AWS::IAM::Role')) facts.push(`${name('data', id)} managed=${list(r.Properties.ManagedPolicyArns).map((a) => deep(a, (x) => ref('data', x))).sort().join(',') || 'none'}`);
  for (const [, p] of D('AWS::IAM::Policy')) {
    for (const role of p.Properties.Roles) for (const s of p.Properties.PolicyDocument.Statement) facts.push(`${ref('data', role)} policy ${statement(s, (x) => ref('data', x))}`);
  }
  const storedSecret = [];
  for (const [id, s] of D('AWS::SecretsManager::Secret')) {
    const p = s.Properties;
    const g = p.GenerateSecretString;
    const value = g
      ? `generated(length=${g.PasswordLength},letters+digits=${g.ExcludePunctuation && !g.IncludeSpace},eachType=${g.RequireEachIncludedType}${g.SecretStringTemplate ? `,template=${json(JSON.parse(g.SecretStringTemplate))},key=${g.GenerateStringKey}` : ''})`
      : dynamic(ref('data', p.SecretString));
    if (!g && !String(value).includes('{secret:')) storedSecret.push(name('data', id));
    facts.push(`${name('data', id)} kms=${ref('data', p.KmsKeyId)} removal=${removal(s)} value=${value} "${p.Description}"`);
  }
  const [[, pg]] = D('AWS::RDS::DBClusterParameterGroup');
  const [[, sng]] = D('AWS::RDS::DBSubnetGroup');
  const [[, db]] = D('AWS::RDS::DBCluster');
  const c = db.Properties;
  if ('MasterUserPassword' in c) storedSecret.push('database');
  const instances = D('AWS::RDS::DBInstance');
  facts.push(`database identifier=${c.DBClusterIdentifier} engine=${c.Engine} version=${c.EngineVersion} port=${c.Port} storageType=${c.StorageType} encrypted=${c.StorageEncrypted} kms=${ref('data', c.KmsKeyId)}`);
  facts.push(`database adminUser=${c.MasterUsername} managedPassword=${c.ManageMasterUserPassword} adminSecretKms=${ref('data', c.MasterUserSecret?.KmsKeyId)} dataApi=${c.EnableHttpEndpoint} iamAuth=${c.EnableIAMDatabaseAuthentication}`);
  facts.push(`database serverlessV2 min=${c.ServerlessV2ScalingConfiguration.MinCapacity} max=${c.ServerlessV2ScalingConfiguration.MaxCapacity} backupRetention=${c.BackupRetentionPeriod} backupWindow=${c.PreferredBackupWindow} maintenanceWindow=${c.PreferredMaintenanceWindow} copyTagsToSnapshot=${c.CopyTagsToSnapshot} logs=${c.EnableCloudwatchLogsExports.join(',')}`);
  facts.push(`database deletionProtection=${c.DeletionProtection} removal=${removal(db)} finalSnapshot=${db.DeletionPolicy === 'Snapshot' ? 'yes' : 'no'} after=${list(db.DependsOn).map((d) => name('data', d)).sort().join(',')}`);
  facts.push(`database allowMajorVersionUpgrade=${[...new Set(instances.map(([, i]) => i.Properties.AllowMajorVersionUpgrade))].join(',')}`);
  facts.push(`database parameters family=${pg.Properties.Family} ${json(pg.Properties.Parameters)} "${pg.Properties.Description}"`);
  facts.push(`database subnets=${sng.Properties.SubnetIds.map((s) => ref('data', s)).sort().join(',')} securityGroups=${c.VpcSecurityGroupIds.map((s) => ref('data', s)).join(',')} "${sng.Properties.DBSubnetGroupDescription}"`);
  for (const [id, i] of instances) {
    const p = i.Properties;
    facts.push(`${name('data', id)} cluster=${ref('data', p.DBClusterIdentifier)} class=${p.DBInstanceClass} engine=${p.Engine} public=${p.PubliclyAccessible} autoMinorVersionUpgrade=${p.AutoMinorVersionUpgrade} performanceInsights=${p.EnablePerformanceInsights} kms=${ref('data', p.PerformanceInsightsKMSKeyId)} retention=${p.PerformanceInsightsRetentionPeriod} promotionTier=${p.PromotionTier} after=${list(i.DependsOn).map((d) => name('data', d)).filter((d) => d.startsWith('instance:')).join(',') || 'none'}`);
  }
  const [[, csg]] = D('AWS::ElastiCache::SubnetGroup');
  const [[, cache]] = D('AWS::ElastiCache::ReplicationGroup');
  const v = cache.Properties;
  const token = dynamic(ref('data', v.AuthToken));
  if (!String(token).startsWith('{secret:')) storedSecret.push('cache');
  facts.push(`cache engine=${v.Engine} version=${v.EngineVersion} parameterGroup=${v.CacheParameterGroupName} nodeType=${v.CacheNodeType} port=${v.Port} network=${v.NetworkType} ipDiscovery=${v.IpDiscovery} "${v.ReplicationGroupDescription}"`);
  facts.push(`cache nodes=${v.NumCacheClusters} zones=${v.PreferredCacheClusterAZs.join(',')} failover=${v.AutomaticFailoverEnabled} multiAz=${v.MultiAZEnabled}`);
  facts.push(`cache atRest=${v.AtRestEncryptionEnabled} kms=${ref('data', v.KmsKeyId)} transit=${v.TransitEncryptionEnabled} mode=${v.TransitEncryptionMode} auth=${token}`);
  facts.push(`cache snapshots=${v.SnapshotRetentionLimit} snapshotWindow=${v.SnapshotWindow} maintenanceWindow=${v.PreferredMaintenanceWindow} autoMinorVersionUpgrade=${v.AutoMinorVersionUpgrade} removal=${removal(cache)} finalSnapshot=no`);
  facts.push(`cache subnets=${csg.Properties.SubnetIds.map((s) => ref('data', s)).sort().join(',')} securityGroups=${v.SecurityGroupIds.map((s) => ref('data', s)).join(',')} "${csg.Properties.Description}"`);
  const [[, fsr]] = D('AWS::EFS::FileSystem');
  const e = fsr.Properties;
  facts.push(`fileSystem encrypted=${e.Encrypted} kms=${ref('data', e.KmsKeyId)} performance=${e.PerformanceMode} throughput=${e.ThroughputMode} lifecycle=${json(e.LifecyclePolicies)} backup=${e.BackupPolicy.Status} removal=${removal(fsr)}`);
  // EFS stores each statement with the file system as its Resource (a proof run read it back); FileSystemPolicy cannot name
  // the file system it belongs to, so an absent Resource is that file system.
  for (const s of e.FileSystemPolicy.Statement) facts.push(`fileSystem policy ${statement({ ...s, Resource: s.Resource ?? 'fileSystem' }, (x) => x)}`);
  facts.push(`fileSystem mountTargets=${D('AWS::EFS::MountTarget').map(([, m]) => `${ref('data', m.Properties.SubnetId)}/${m.Properties.SecurityGroups.map((s) => ref('data', s)).join('+')}`).sort().join(',')}`);
  for (const [id, a] of D('AWS::EFS::AccessPoint')) {
    const p = a.Properties;
    facts.push(`${name('data', id)} fileSystem=${ref('data', p.FileSystemId)} posix=${p.PosixUser.Uid}:${p.PosixUser.Gid} creation=${p.RootDirectory.CreationInfo.OwnerUid}:${p.RootDirectory.CreationInfo.OwnerGid}/${p.RootDirectory.CreationInfo.Permissions}`);
  }
  facts.push(`stored secret values: ${storedSecret.sort().join(',') || 'none'}`);

  // Which layer takes values from which (Network imports nothing, Data only from Network).
  facts.push(`inputs network<-${['config', ...imports(stacks.network)].join(',')}`);
  facts.push(`inputs data<-${['config', ...imports(stacks.data)].join(',')}`);
  return facts;
}

/** A generated secret value in the words both sides share (frontend secrets). */
const generatedSecret = (g) => `generated(length=${g.length},punctuation=${g.punctuation},space=${g.space},eachType=${g.eachType},template=${json(g.template)},key=${g.key})`;
/** Secrets Manager's punctuation set (GetRandomPassword), which a generated password with punctuation draws from. */
const SM_PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';

/** The Frontend facts no other layer has: mail identity and DKIM, private zones, the SMTP user, secrets. */
function cdkFrontendFacts(t, r, n) {
  const facts = [];
  const of = (type) => Object.entries(t.Resources).filter(([, x]) => x.Type === type);
  for (const [id, x] of of('AWS::SES::EmailIdentity')) {
    const p = x.Properties;
    facts.push(`${n(id)} identity=${p.EmailIdentity} dkim=${p.DkimAttributes?.SigningEnabled === false ? 'off' : 'easy'} keyLength=${p.DkimSigningAttributes?.NextSigningKeyLength ?? 'default'}`);
    facts.push(`${n(id)} configurationSet=${p.ConfigurationSetAttributes?.ConfigurationSetName ?? 'none'} mailFrom=${p.MailFromAttributes?.MailFromDomain ?? 'none'}`);
  }
  for (const [, x] of of('AWS::Route53::RecordSet').filter(([, y]) => typeof y.Properties.Name !== 'string')) {
    const p = x.Properties;
    const [identity, attribute] = p.Name['Fn::GetAtt'];
    const i = attribute.match(/^DkimDNSTokenName(\d)$/)?.[1];
    const value = list(p.ResourceRecords).map((v) => (v['Fn::GetAtt']?.[0] === identity ? v['Fn::GetAtt'][1] : json(v))).join(',');
    facts.push(`${n(identity)} dkim record ${i} zone=${r(p.HostedZoneId)} ${p.Type} ttl=${p.TTL} value=${value}`);
  }
  for (const [id, x] of of('AWS::Route53::HostedZone')) {
    const p = x.Properties;
    facts.push(`${n(id)} name=${p.Name.replace(/\.$/, '')} private=${(p.VPCs ?? []).map((v) => `${r(v.VPCId)}@${v.VPCRegion}`).join(',') || 'no'} "${p.HostedZoneConfig?.Comment}"`);
  }
  for (const [id] of of('AWS::IAM::Group')) facts.push(`${n(id)} group`);
  for (const [id, x] of of('AWS::IAM::User')) facts.push(`${n(id)} groups=${list(x.Properties.Groups).map(r).sort().join(',')} managed=${list(x.Properties.ManagedPolicyArns).join(',') || 'none'} console=${x.Properties.LoginProfile ? 'yes' : 'no'}`);
  for (const [id, x] of of('AWS::SecretsManager::Secret')) {
    const p = x.Properties;
    const g = p.GenerateSecretString;
    const value = g ? generatedSecret({ length: g.PasswordLength ?? 32, punctuation: !g.ExcludePunctuation, space: g.IncludeSpace ?? true, eachType: g.RequireEachIncludedType ?? true,
      template: g.SecretStringTemplate ? JSON.parse(g.SecretStringTemplate) : null, key: g.GenerateStringKey ?? null }) : p.SecretString === undefined ? 'none' : 'stored';
    facts.push(`${n(id)} kms=${r(p.KmsKeyId)} removal=${x.DeletionPolicy === 'Retain' ? 'retain' : 'delete'} value=${value} "${p.Description}"`);
  }
  return facts;
}

/** The Scaler facts no other layer has: topic and its policy, schedules, the lifecycle rule, alarms. */
function cdkScalerFacts(t, r, n) {
  const facts = [];
  const of = (type) => Object.entries(t.Resources).filter(([, x]) => x.Type === type);
  for (const [id, x] of of('AWS::SNS::Topic')) facts.push(`${n(id)} displayName=${x.Properties.DisplayName} kms=${r(x.Properties.KmsMasterKeyId)} fifo=${x.Properties.FifoTopic ?? false}`);
  for (const [, x] of of('AWS::SNS::TopicPolicy')) for (const topic of x.Properties.Topics) for (const st of x.Properties.PolicyDocument.Statement) facts.push(`${r(topic)} topic policy ${statementDeep(st, r)}`);
  for (const [id, x] of of('AWS::SNS::Subscription')) facts.push(`${n(id)} topic=${r(x.Properties.TopicArn)} ${x.Properties.Protocol}:${x.Properties.Endpoint}`);
  for (const [id, x] of of('AWS::Scheduler::ScheduleGroup')) facts.push(`${n(id)} name=${x.Properties.Name}`);
  for (const [id, x] of of('AWS::Scheduler::Schedule')) {
    const p = x.Properties;
    const g = p.Target.RetryPolicy;
    facts.push(`${n(id)} group=${p.GroupName} expression=${p.ScheduleExpression} timeZone=${p.ScheduleExpressionTimezone} window=${p.FlexibleTimeWindow.Mode} state=${p.State} target=${r(p.Target.Arn)} role=${r(p.Target.RoleArn)} input=${json(JSON.parse(p.Target.Input))} retry=${g.MaximumRetryAttempts}/${g.MaximumEventAgeInSeconds} "${p.Description}"`);
    facts.push(`${n(id)} after=${list(x.DependsOn).map(n).sort().join(',') || 'none'}`);
  }
  for (const [id, x] of of('AWS::Events::Rule')) {
    const p = x.Properties;
    facts.push(`${n(id)} pattern=${json(p.EventPattern)} schedule=${p.ScheduleExpression ?? 'none'} bus=${p.EventBusName ?? 'default'} state=${p.State} "${p.Description}"`);
    for (const g of p.Targets) facts.push(`${n(id)} target ${g.Id} ${r(g.Arn)} retry=${g.RetryPolicy?.MaximumRetryAttempts}/${g.RetryPolicy?.MaximumEventAgeInSeconds} input=${g.Input ?? 'none'} role=${g.RoleArn ? r(g.RoleArn) : 'none'}`);
  }
  for (const [id, x] of of('AWS::Lambda::Permission')) {
    const p = x.Properties;
    facts.push(`${n(id)} ${p.Action} function=${r(p.FunctionName)} principal=${p.Principal} source=${r(p.SourceArn)} sourceAccount=${p.SourceAccount ?? 'none'}`);
  }
  // A metric math alarm (Metrics) has no metric of its own.
  const math = (p) => queries(list(p.Metrics).map((q) => ({ id: q.Id, expression: q.Expression, returnData: q.ReturnData ?? true, namespace: q.MetricStat?.Metric.Namespace,
    metric: q.MetricStat?.Metric.MetricName, dimensions: list(q.MetricStat?.Metric.Dimensions).map((d) => [d.Name, d.Value]), stat: q.MetricStat?.Stat, period: q.MetricStat?.Period })), (k, v) => r(v));
  for (const [id, x] of of('AWS::CloudWatch::Alarm')) {
    const p = x.Properties;
    const actions = (a) => list(a).map(r).sort().join(',') || 'none';
    facts.push(`${n(id)} name=${p.AlarmName} metric=${p.Namespace}/${p.MetricName} dimensions=${json(Object.fromEntries(list(p.Dimensions).map((d) => [d.Name, r(d.Value)])))} statistic=${p.Statistic} period=${p.Period} threshold=${p.Threshold} operator=${p.ComparisonOperator} periods=${p.EvaluationPeriods} datapoints=${p.DatapointsToAlarm ?? 'none'} missing=${p.TreatMissingData} alarm=${actions(p.AlarmActions)} insufficient=${actions(p.InsufficientDataActions)} ok=${actions(p.OKActions)} enabled=${p.ActionsEnabled ?? true} metrics=${math(p)} "${p.AlarmDescription}"`);
  }
  // The dashboard's body, with each reference in it as {<name>} (an exported value, a function's name).
  for (const [id, x] of of('AWS::CloudWatch::Dashboard')) {
    const b = x.Properties.DashboardBody;
    const text = typeof b === 'string' ? b : b['Fn::Join'][1].map((p) => (typeof p === 'string' ? p : `{${r(p)}}`)).join(b['Fn::Join'][0]);
    facts.push(`${n(id)} name=${x.Properties.DashboardName}`, ...dashboardWidgets(n(id), JSON.parse(text), (k, v) => v));
  }
  return facts;
}

// ---- Terraform side

/** The top-level blocks of the HCL files of a module: `<kind> "<type>" "<name>"` -> attribute text at depth 1. */
function hclBlocks(dir) {
  const blocks = {};
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.tf'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const head = lines[i].match(/^(resource|ephemeral) "(\w+)" "(\w+)" \{$/);
      if (!head) continue;
      const attrs = {};
      // The arguments of its lifecycle block as lifecycle.<name> (destroy).
      for (let depth = 1, j = i + 1, lifecycle = false; depth > 0 && j < lines.length; j++) {
        const a = depth === 1 && lines[j].match(/^ {2}(\w+)\s*=\s*(.+)$/);
        if (a) attrs[a[1]] = a[2].trim();
        const l = lifecycle && depth === 2 && lines[j].match(/^ {4}(\w+)\s*=\s*(.+)$/);
        if (l) attrs[`lifecycle.${l[1]}`] = l[2].trim();
        if (depth === 1 && /^ {2}lifecycle \{$/.test(lines[j])) lifecycle = true;
        depth += (lines[j].match(/\{/g) ?? []).length - (lines[j].match(/\}/g) ?? []).length;
        if (depth === 1) lifecycle = false;
      }
      blocks[`${head[1] === 'ephemeral' ? 'ephemeral.' : ''}${head[2]}.${head[3]}`] = attrs;
    }
  }
  return blocks;
}

/** A local map of the data module in its fixed form: `name = { ... }` lines, each a flat object or a number. */
function hclLocalMap(dir, local) {
  const text = fs.readdirSync(dir).filter((f) => f.endsWith('.tf')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const value = (s) => (/^\d+$/.test(s) ? Number(s) : s === 'true' || s === 'false' ? s === 'true' : JSON.parse(s));
  const object = (s) => Object.fromEntries(s.split(/, (?=\w+ =)/).map((p) => p.split(/\s*=\s*/)).map(([a, b]) => [a, value(b)]));
  const inline = text.match(new RegExp(`\\n  ${local}\\s*= \\{ (.*) \\}\\n`))?.[1];
  if (inline) return object(inline);
  const body = text.match(new RegExp(`\\n  ${local}\\s*= \\{\\n([\\s\\S]*?)\\n  \\}\\n`))?.[1];
  if (!body) throw new Error(`terraform/modules/data: local.${local} not found in its fixed form`);
  return Object.fromEntries(body.split('\n').filter((l) => /^\s+\w+\s*=/.test(l)).map((l) => {
    const [, k, v] = l.match(/^\s+(\w+)\s*=\s*(.+)$/);
    const obj = v.match(/^\{ (.*) \}$/);
    return [k, obj ? object(obj[1]) : value(v)];
  }));
}

/**
 * override_resource blocks that give each resource of the plan whose id or ARN another resource reads a value of its
 * own in the form the provider checks: under the mock, an unset ARN is a random string, which a launch
 * template, listener or Auto Scaling group refuses, and the mock file's defaults give every resource of a type the
 * same value, which would make a reference ambiguous. Addresses the mock file overrides itself keep its values.
 */
function mockOverrides(plan) {
  const mockFile = fs.readFileSync(path.join(ROOT, 'terraform', 'tests', 'mocks', 'aws.tfmock.hcl'), 'utf8');
  const taken = new Set([...mockFile.matchAll(/^\s*target\s*=\s*(.+)$/gm)].map((m) => m[1].trim()));
  const a = config.account;
  const r = config.region;
  const forms = {
    aws_iam_role: (i) => ({ arn: `arn:aws:iam::${a}:role/parity-${i}`, name: `parity-${i}` }),
    aws_iam_instance_profile: (i) => ({ arn: `arn:aws:iam::${a}:instance-profile/parity-${i}` }),
    aws_cloudwatch_log_group: (i) => ({ arn: `arn:aws:logs:${r}:${a}:log-group:parity-${i}` }),
    aws_lb: (i) => ({ arn: `arn:aws:elasticloadbalancing:${r}:${a}:loadbalancer/net/parity-${i}/${String(i).padStart(16, '0')}`, dns_name: `parity-${i}.elb.${r}.amazonaws.com`, zone_id: `ZPARITY${i}` }),
    aws_lb_target_group: (i) => ({ arn: `arn:aws:elasticloadbalancing:${r}:${a}:targetgroup/parity-${i}/${String(i).padStart(16, '0')}` }),
    aws_launch_template: (i) => ({ id: `lt-${String(i).padStart(17, '0')}` }),
    aws_lambda_function: (i) => ({ arn: `arn:aws:lambda:${r}:${a}:function:parity-${i}` }),
    // Listeners (the slots' rules and the listener certificates take their ARN), and a result of its own
    // for each deploy helper call, so that every version a task definition carries names its call and attribute.
    aws_lb_listener: (i) => ({ arn: `arn:aws:elasticloadbalancing:${r}:${a}:listener/app/parity-${i}/${String(i).padStart(16, '0')}/${String(i).padStart(16, '0')}` }),
    // What a schedule, an event target, a permission, an alarm or a function's mount takes must have the
    // form of an ARN.
    aws_sns_topic: (i) => ({ arn: `arn:aws:sns:${r}:${a}:parity-${i}` }),
    aws_cloudwatch_event_rule: (i) => ({ arn: `arn:aws:events:${r}:${a}:rule/parity-${i}` }),
    aws_sqs_queue: (i) => ({ arn: `arn:aws:sqs:${r}:${a}:parity-${i}.fifo`, url: `https://sqs.${r}.amazonaws.com/${a}/parity-${i}.fifo` }),
    aws_scheduler_schedule_group: (i) => ({ arn: `arn:aws:scheduler:${r}:${a}:schedule-group/parity-${i}` }),
    aws_efs_access_point: (i) => ({ arn: `arn:aws:elasticfilesystem:${r}:${a}:access-point/fsap-${String(i).padStart(17, '0')}` }),
    aws_lambda_invocation: (i) => ({ result: JSON.stringify(JSON.stringify({ physicalId: `parity-${i}`, data: Object.fromEntries(['greenlight', 'scalelite', 'CredentialsVersion'].map((k) => [k, `parity-${i}-${k}`])) })) }),
    // An override replaces the mock file's defaults, so the validation record ACM returns comes along.
    aws_acm_certificate: (i, after) => ({
      arn: `"arn:aws:acm:${r}:${a}:certificate/parity-${i}"`,
      domain_validation_options: `[${[...new Set([after.domain_name, ...(after.subject_alternative_names ?? [])])].map((d, j) => `{ domain_name = "${d}", resource_record_name = "_parity-${i}-${j}.${d.replace(/^\*\./, '')}.", resource_record_type = "CNAME", resource_record_value = "_parity-${i}-${j}.acm-validations.aws." }`).join(', ')}]`,
    }),
  };
  const blocks = (plan.resource_changes ?? []).filter((rc) => rc.mode === 'managed' && forms[rc.type] && !taken.has(rc.address)).map((rc, i) => {
    const values = Object.entries(forms[rc.type](i + 1, rc.change.after)).map(([k, v]) => `    ${k} = ${v.startsWith('"') || v.startsWith('[') ? v : `"${v}"`}`).join('\n');
    return `override_resource {\n  target = ${rc.address}\n  values = {\n${values}\n  }\n}\n`;
  });
  return blocks.join('\n');
}

async function terraformState(variant) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  const copy = (from, to = from) => fs.cpSync(path.join(ROOT, from), path.join(tmp, to), {
    recursive: true, filter: (src) => !/[\\/]\.terraform([\\/]|$)|\.tfstate|\.tfplan$/.test(src),
  });
  copy('terraform');
  copy('config');
  copy('images.lock.json');
  copy('images.lock.schema.json');
  copy('eks.lock.json');
  copy('eks.lock.schema.json');
  copy('generations.lock.json');
  // The host files the launch templates read (templatefile), as the CDK app reads them.
  copy('assets');
  // The deploy helpers' zip of the automation build (the generation guard), as the CDK app takes it.
  copy('automation/dist');
  if (variant.secondSet) {
    // The image and generations locks of the variant: g2 runs the second set (secondSet), as the CDK side builds it.
    const lock = JSON.parse(fs.readFileSync(path.join(tmp, 'images.lock.json'), 'utf8'));
    const gens = JSON.parse(fs.readFileSync(path.join(tmp, 'generations.lock.json'), 'utf8'));
    lock.hostImageSets['bbb-test'] = secondSet(lock, gens.generations.g1.images);
    gens.generations.g2 = { ...gens.generations.g1, images: 'bbb-test', note: 'tools/parity-check.mjs variant only' };
    fs.writeFileSync(path.join(tmp, 'images.lock.json'), JSON.stringify(lock, null, 2));
    fs.writeFileSync(path.join(tmp, 'generations.lock.json'), JSON.stringify(gens, null, 2));
  }
  const dir = path.join(tmp, 'terraform');
  // A local backend and a provider without credentials that never looks up an account; the tree's files stay as they are.
  fs.writeFileSync(path.join(dir, 'zz_parity_override.tf'), `terraform {
  backend "local" {}
}

provider "aws" {
  allowed_account_ids         = null
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}
`);
  // The registry module's outputs (image references and pull rights), which no resource holds; not with the preview of
  // platform eks, which plans no Registry layer.
  fs.writeFileSync(path.join(dir, 'zz_parity_outputs.tf'), `output "parity_registry" {
  value = { images = module.registry.images, repository_arns = module.registry.repository_arns, pull = module.registry.pull }
}
`);
  const vars = [`config = "${CONFIG_NAME}"`, `config_dir = "../${variant.dir}"`, ...(variant.eks ? ['eks_preview = true'] : [])];
  // The preview of platform eks plans the whole root module, without -target since landing F10.
  const planTarget = variant.eks ? ['-var=eks_preview=true'] : [];
  // Without a Docker Hub credential the root module's check docker_hub_direct warns, which a test run must expect.
  const direct = config.dockerHubCredentialArn ? '' : '\n  expect_failures = [check.docker_hub_direct]\n';
  const testFile = (overrides) => fs.writeFileSync(path.join(dir, 'tests', 'zz-parity.tftest.hcl'), `mock_provider "aws" {
  source = "./tests/mocks"
}
${overrides}
run "parity" {
  command = apply

  variables {
    ${vars.join('\n    ')}
  }
${direct}}
`);
  const cache = process.env.TF_PLUGIN_CACHE_DIR || (fs.existsSync(path.join(ROOT, 'terraform', '.terraform', 'providers')) ? path.join(ROOT, 'terraform', '.terraform', 'providers') : undefined);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: 'true', ...(cache ? { TF_PLUGIN_CACHE_DIR: cache } : {}),
    // No credentials of this host: fixed invalid keys, no shared files, no instance metadata, every endpoint closed.
    AWS_ACCESS_KEY_ID: 'offline', AWS_SECRET_ACCESS_KEY: 'example', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    AWS_EC2_METADATA_DISABLED: 'true', AWS_ENDPOINT_URL: 'http://127.0.0.1:9',
  };
  const tf = (...args) => run(TERRAFORM, args, { cwd: dir, env, maxBuffer: 1 << 30 });
  try {
    await tf('init', '-input=false', '-no-color', '-lockfile=readonly');
    await tf('plan', '-input=false', '-no-color', '-lock=false', `-var=config=${CONFIG_NAME}`, `-var=config_dir=../${variant.dir}`, ...planTarget, '-out=parity.tfplan');
    const plan = JSON.parse((await tf('show', '-json', 'parity.tfplan')).stdout);
    testFile(mockOverrides(plan));
    // --plan-out <dir>: the planned resources with their resolved values, one per line, for a text scan that cannot
    // read Terraform variables (an account security precheck reads each rule's CIDR and ports on its line).
    const out = process.argv.indexOf('--plan-out');
    if (out > 0) {
      const planned = [plan.planned_values.root_module, ...(plan.planned_values.root_module.child_modules ?? [])].flatMap((m) => m.resources ?? []);
      fs.writeFileSync(path.join(process.argv[out + 1], `plan-${CONFIG_NAME}.json`), `[\n${planned.map((r) => JSON.stringify({ address: r.address, values: r.values })).join(',\n')}\n]\n`);
    }
    let stdout;
    try {
      ({ stdout } = await tf('test', '-json', '-verbose', '-no-color', '-filter=tests/zz-parity.tftest.hcl'));
    } catch (e) {
      throw new Error(`terraform test under the mock provider failed:\n${(e.stdout ?? '').split('\n').filter((l) => l.includes('"diagnostic"')).map((l) => JSON.parse(l)['@message']).join('\n') || e.message}`);
    }
    const state = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.type === 'test_state')?.test_state;
    if (!state) throw new Error('terraform test printed no state');
    if (variant.eks) {
      // Landing F10 (PE2 finding P2-F2): `terraform destroy` without -target plans on platform eks. Its refresh before the
      // destroy evaluates the whole configuration once the state holds anything; here only the upstream file, no AWS object.
      // terraform test's own teardown does not run that refresh, so it cannot show this.
      await tf('apply', '-input=false', '-no-color', '-auto-approve', `-var=config=${CONFIG_NAME}`, `-var=config_dir=../${variant.dir}`, '-var=eks_preview=true', '-target=data.http.upstream');
      try {
        await tf('plan', '-destroy', '-input=false', '-no-color', `-var=config=${CONFIG_NAME}`, `-var=config_dir=../${variant.dir}`, '-var=eks_preview=true');
      } catch (e) {
        throw new Error(`terraform plan -destroy without -target failed:\n${(e.stderr || e.stdout || e.message).trim()}`);
      }
    }
    // Since landing F10 module.scaler has count (one instance with platform ecs); the facts below read it as one module.
    const single = (o) => JSON.parse(JSON.stringify(o).replaceAll('module.scaler[0]', 'module.scaler'));
    return { plan: single(plan), state: single(state), tmp };
  } finally {
    if (!process.argv.includes('--keep')) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function terraformFacts(variant, { plan, state }) {
  const facts = [];
  // module.scaler_eks (platform eks, landing E06c) is compared by the Scaler block at the end (scalerParity).
  const resources = (state.root_module.child_modules ?? []).filter((m) => m.address !== 'module.scaler_eks[0]').flatMap((m) => m.resources ?? []);
  const ofType = (mod, type) => resources.filter((r) => r.address.startsWith(`module.${mod}.`) && r.type === type && r.mode === 'managed');
  const one = (mod, type) => ofType(mod, type)[0]?.values ?? {};

  const name = (r) => {
    const a = r.address.replace(/^module\.\w+\./, '');
    if (r.type === 'aws_cloudwatch_log_group') return `logGroup:${r.values.name}`;
    if (r.type === 'aws_cloudwatch_log_metric_filter') return `metricFilter:${r.values.log_group_name}:${r.values.metric_transformation.map((m) => m.name).join(',')}`;
    if (r.type === 'aws_efs_access_point') return `accessPoint:${r.values.root_directory[0].path}`;
    if (r.type === 'aws_eks_addon') return `addon:${r.values.addon_name}`;
    if (r.type === 'aws_eks_access_entry' && a === 'aws_eks_access_entry.guard_kube[0]') return 'guard:KubeAccess';
    if (r.type === 'aws_eks_access_entry') return `eks:${a.match(/\["(\w+)"\]$/)[1]}`;
    if (TF_NAMES[a]) return TF_NAMES[a];
    if (r.address.startsWith('module.frontend.')) {
      for (const [re, f] of TF_FRONTEND_NAMES) {
        const m = a.match(re);
        if (m) return `fe:${f(m)}`;
      }
    }
    if (r.address.startsWith('module.scaler.')) {
      for (const [re, f] of TF_SCALER_NAMES) {
        const m = a.match(re);
        if (m) return `sc:${f(m)}`;
      }
    }
    for (const [re, f] of TF_SLOT_NAMES) {
      const m = a.match(re);
      if (m) return f(m);
    }
    const fixed = {
      'aws_vpc.this': 'vpc', 'aws_internet_gateway.this': 'igw', 'aws_kms_key.this': 'key', 'aws_iam_role.flow_log': 'role:flowLog',
      'aws_elasticache_replication_group.this': 'cache', 'aws_rds_cluster.this': 'database', 'aws_rds_cluster_instance.writer': 'instance:writer',
      'aws_rds_cluster_instance.reader': 'instance:reader', 'aws_efs_file_system.this': 'fileSystem', 'aws_secretsmanager_secret.livekit_keys': 'secret:livekitKeys',
      'aws_iam_role.creation_template': 'role:creationTemplate', 'aws_ec2_managed_prefix_list.own_hosts': 'pl:ownHosts',
    };
    if (fixed[a]) return fixed[a];
    const m = a.match(/^(aws_\w+)\.(\w+)\[(?:"([^"]+)"|(\d+))\]$/);
    if (m) {
      const k = m[3] ?? Number(m[4]);
      if (m[1] === 'aws_subnet') return `subnet:${m[2]}[${k}]`;
      if (m[1] === 'aws_security_group') return `sg:${k}`;
      if (m[1] === 'aws_secretsmanager_secret') return `secret:${{ generated: 'generated', redis_url: 'redisUrl', database_user: 'databaseUser' }[m[2]] ?? m[2]}.${k}`;
    }
    return `tf:${r.address}`;
  };
  // Every id and ARN is a distinct mock value, so a value names exactly one resource.
  const byValue = {};
  for (const r of resources) {
    // An event target's and a topic policy's arn is the ARN of what they name, not their own.
    if (['aws_cloudwatch_event_target', 'aws_sns_topic_policy'].includes(r.type)) continue;
    for (const k of ['id', 'arn']) if (typeof r.values?.[k] === 'string') byValue[r.values[k]] ??= name(r);
  }
  // A log group by its name (awslogs-group) and by the ARN of its streams (<arn>:*, which is what
  // CloudFormation's Fn::GetAtt Arn of a log group returns); a role or cluster by its name; a load balancer by its DNS name.
  const byName = {};
  const byDns = {};
  const embedded = {};
  for (const r of resources.filter((x) => x.mode === 'managed')) {
    if (r.type === 'aws_cloudwatch_log_group') Object.assign(byValue, { [r.values.name]: name(r), [`${r.values.arn}:*`]: name(r) });
    if (['aws_iam_role', 'aws_ecs_cluster'].includes(r.type)) byName[r.values.name] = name(r);
    if (r.type === 'aws_lambda_function') byName[r.values.function_name] = name(r);
    // A queue by its URL (CloudFormation's Ref of a queue).
    if (r.type === 'aws_sqs_queue') byValue[r.values.url] ??= name(r);
    // A group or user by its name; Aurora's admin secret and writer endpoint; per deploy helper call the
    // values of its result (each call has its own under the parity mock), as <call>.<attribute> like CDK's Fn::GetAtt.
    if (['aws_iam_group', 'aws_iam_user'].includes(r.type)) byName[r.values.name] = name(r);
    if (r.type === 'aws_route53_zone') byValue[r.values.zone_id] ??= name(r);
    if (r.type === 'aws_rds_cluster') {
      byValue[r.values.master_user_secret?.[0]?.secret_arn] ??= name(r);
      embedded[r.values.endpoint] = `{${name(r)}}`;
    }
    if (r.type === 'aws_lambda_invocation') for (const [k, v] of Object.entries(JSON.parse(r.values.result ?? '{}').data ?? {})) byValue[v] ??= `${name(r)}.${k}`;
    if (r.type === 'aws_lb') {
      byDns[r.values.dns_name] = `{${name(r)}.DNSName}`;
      byValue[r.values.zone_id] ??= name(r);
    }
    // A load balancer or target group by its full name (arn_suffix, CloudFormation's
    // LoadBalancerFullName and TargetGroupFullName); a Fargate service by its name (CloudFormation's Name).
    if (['aws_lb', 'aws_lb_target_group'].includes(r.type)) byValue[r.values.arn_suffix] ??= name(r);
    if (r.type === 'aws_ecs_service') byName[r.values.name] = name(r);
    // An Auto Scaling group by its name (CloudFormation's Ref): the TURN CPU alarm's dimension.
    if (r.type === 'aws_autoscaling_group') byName[r.values.name] = name(r);
    // Platform eks (landing E04): the cluster by its endpoint and certificate authority (CloudFormation's Fn::GetAtt).
    if (r.type === 'aws_eks_cluster') for (const v of [r.values.endpoint, r.values.certificate_authority?.[0]?.data]) if (v) byValue[v] ??= name(r);
  }
  const ref = (v) => (v === undefined || v === null ? undefined : byValue[v] ?? v);
  // In an IAM statement, a log group's provider arn (no :*) names the group, not its streams: CreateLogStream and
  // PutLogEvents are refused on it (stage pe2, PE2c-F6), while CloudFormation's Fn::GetAtt Arn is the stream form.
  const groupArns = new Set(resources.filter((x) => x.mode === 'managed' && x.type === 'aws_cloudwatch_log_group').map((x) => x.values.arn));
  const iamRef = (v) => (groupArns.has(v) ? `${ref(v)}(group ARN without :*)` : ref(v));
  // A string inside a value: an ECS secret's field reference (<arn>:<field>::), or a text with an endpoint in it.
  const refText = (v) => {
    if (typeof v !== 'string' || byValue[v] !== undefined || byName[v] !== undefined) return byValue[v] ?? byName[v] ?? v;
    const field = v.match(/^(.+?)(:\w+::)$/);
    if (field && byValue[field[1]]) return `{${byValue[field[1]]}}${field[2]}`;
    // A list of references joined by commas (the recording worker's SUBNETS), as CDK's Fn::Join writes it.
    if (v.includes(',') && v.split(',').every((x) => byValue[x] !== undefined)) return v.split(',').map((x) => `{${byValue[x]}}`).join(',');
    return Object.entries(embedded).reduce((t, [from, to]) => t.split(from).join(to), v);
  };

  // Counts and tags, per layer. The tags come from the plan with the real provider, which applies default_tags.
  const mapped = new Set(Object.values(TYPES));
  for (const layer of variant.layers) {
    const counts = {};
    for (const r of resources.filter((x) => x.mode === 'managed' && x.address.startsWith(`module.${layer}.`))) {
      // The ACM validation record: CloudFormation writes it as part of the certificate (DomainValidationOptions).
      // Landing E15b: the guard call per slot, which only Terraform has (GUARD_ORDER).
      const type = r.type === 'aws_route53_record' && /_validation(\[|$)/.test(r.address) ? 'aws_route53_record(acm-validation)'
        : r.type === 'aws_lambda_invocation' && /\.guard_slot\[/.test(r.address) ? 'aws_lambda_invocation(guard-slot)' : r.type;
      counts[type] = (counts[type] ?? 0) + 1;
    }
    for (const type of mapped) facts.push(`count ${layer} ${type}=${counts[type] ?? 0}`);
    for (const [type, n] of Object.entries(counts)) if (!mapped.has(type) && !TF_FOLDED.includes(type)) facts.push(`count ${layer} terraform-only ${type}=${n}`);
  }
  for (const rc of plan.resource_changes ?? []) {
    if (rc.mode !== 'managed' || !variant.layers.includes(rc.module_address?.replace(/^module\./, ''))) continue;
    if (rc.type.startsWith('random_') || rc.type === 'tls_private_key') facts.push(`stored secret values: ${rc.address}`);
    if (rc.change.after && 'tags_all' in rc.change.after && !tagged(rc.change.after.tags_all)) facts.push(`untagged ${rc.address}`);
  }
  facts.push('tags project, stage and owner on every resource that takes tags');

  // Registry: from the plan, whose values are all built from the configuration (under the mock, an unset computed
  // value such as a repository's kms_key would be a random string); references from the plan's configuration.
  if (variant.layers.includes('registry')) {
    const rcs = (type) => (plan.resource_changes ?? []).filter((rc) => rc.module_address === 'module.registry' && rc.mode === 'managed' && rc.type === type);
    const resourcesOf = plan.configuration.root_module.module_calls.registry.module.resources;
    const refTo = (address, attribute) => {
      const target = (resourcesOf.find((x) => x.address === address)?.expressions?.[attribute]?.references ?? []).find((x) => /^aws_\w+\.\w+$/.test(x));
      return target ? name({ address: target, type: target.split('.')[0], values: {} }) : 'none';
    };
    const kms = (e) => (e?.[0]?.encryption_type === 'KMS' ? e[0].kms_key || 'aws/ecr' : 'none');
    const lifecycles = rcs('aws_ecr_lifecycle_policy').map((x) => x.change.after);
    const policies = rcs('aws_ecr_repository_policy').map((x) => x.change.after);
    for (const { change: { after: v } } of rcs('aws_ecr_repository')) {
      const lifecycle = lifecycles.find((l) => l.repository === v.name);
      const policy = policies.find((l) => l.repository === v.name);
      facts.push(`repository ${v.name} mutability=${v.image_tag_mutability} scanOnPush=${v.image_scanning_configuration?.[0]?.scan_on_push} encryption=${v.encryption_configuration?.[0]?.encryption_type} kms=${kms(v.encryption_configuration)} emptyOnDelete=${v.force_delete} removal=delete lifecycle=${lifecycle ? json(JSON.parse(lifecycle.policy)) : 'none'} policy=${policy ? json(JSON.parse(policy.policy)) : 'none'}`);
    }
    for (const { change: { after: v } } of rcs('aws_ecr_pull_through_cache_rule')) {
      facts.push(`cacheRule ${v.ecr_repository_prefix} url=${v.upstream_registry_url} credential=${v.credential_arn ?? 'none'} role=${v.custom_role_arn ?? 'none'} upstreamPrefix=${v.upstream_repository_prefix ?? 'none'}`);
    }
    for (const { change: { after: v } } of rcs('aws_ecr_repository_creation_template')) {
      facts.push(`template ${v.prefix} appliedFor=${[...v.applied_for].sort().join(',')} mutability=${v.image_tag_mutability} encryption=${v.encryption_configuration?.[0]?.encryption_type} kms=${kms(v.encryption_configuration)} lifecycle=${v.lifecycle_policy ? json(JSON.parse(v.lifecycle_policy)) : 'none'} policy=${v.repository_policy ? json(JSON.parse(v.repository_policy)) : 'none'} tags=${json(v.resource_tags ?? {})} role=${refTo('aws_ecr_repository_creation_template.this', 'custom_role_arn')} "${v.description}"`);
    }
    const attached = rcs('aws_iam_role_policy_attachment').map((x) => x.change.after.policy_arn);
    for (const rc of rcs('aws_iam_role')) {
      const v = rc.change.after;
      const role = name({ address: rc.address, type: rc.type, values: v });
      facts.push(`${role} managed=${[...list(v.managed_policy_arns), ...attached].join(',') || 'none'} "${v.description}"`);
      for (const st of JSON.parse(v.assume_role_policy).Statement) facts.push(`${role} trust ${statement(st, (x) => x)}`);
    }
    for (const rc of rcs('aws_iam_role_policy')) {
      const v = rc.change.after;
      for (const st of JSON.parse(v.policy).Statement) facts.push(`${refTo(`aws_iam_role_policy.${rc.name}`, 'role')} policy ${v.name} ${statement(st, (x) => x)}`);
    }
    // What the later layers take: the reference of every image key and the pull rights of a role that pulls it.
    const out = plan.planned_values?.outputs?.parity_registry?.value;
    if (!out?.images) throw new Error('the plan has no output parity_registry with the images');
    for (const [key, image] of Object.entries(out.images)) facts.push(`image ${key} ${image}`);
    for (const [key, arn] of Object.entries(out.repository_arns)) {
      const statements = arn === null ? [] : [`${[...out.pull.repository_actions].sort().join(',')} on ${arn}`, `${[...out.pull.authorization_actions].sort().join(',')} on *`];
      facts.push(`pull ${key} ${statements.sort().join(' + ') || 'none'}`);
    }
    for (const c of plan.checks ?? []) {
      for (const i of c.instances ?? []) if (i.status === 'fail') for (const pr of i.problems ?? []) facts.push(`warning ${pr.message}`);
    }
  }
  const calls = plan.configuration.root_module.module_calls;
  const inputs = (m) => [...new Set(Object.values(calls[m].expressions ?? {}).flatMap((x) => x.references ?? [])
    .map((r) => r.match(/^(?:local\.(config)|module\.(\w+))$/)).filter(Boolean).map((x) => x[1] ?? x[2]))].sort((a, b) => (a === 'config' ? -1 : b === 'config' ? 1 : a.localeCompare(b)));
  if (variant.layers.includes('registry')) facts.push(`inputs registry<-${inputs('registry').join(',')}`);

  // Cluster and Media: settings from the plan (built from the configuration; under the mock, a computed
  // value nobody set would be a random string), references from the mock state, where each id and ARN names one resource.
  const planned = Object.fromEntries((plan.resource_changes ?? []).filter((rc) => rc.mode === 'managed').map((rc) => [rc.address, rc.change.after ?? {}]));
  for (const layer of ['cluster', 'frontend', 'media', 'scaler'].filter((l) => variant.layers.includes(l))) {
    const R = (type) => ofType(layer, type).map((x) => ({ s: x.values, p: planned[x.address] ?? {}, n: name(x), x }));
    for (const { p, n, x } of resources.filter((y) => y.mode === 'managed' && y.address.startsWith(`module.${layer}.`)).map((y) => ({ p: planned[y.address] ?? {}, n: name(y), x: y }))) {
      const own = x.type === 'aws_autoscaling_group' ? Object.fromEntries((p.tag ?? []).map((t) => [t.key, t.value])) : (p.tags ?? {});
      const extra = Object.fromEntries(Object.entries(own).filter(([k]) => !(k in TAGS) && k !== 'Name'));
      if (Object.keys(extra).length) facts.push(`tag ${n} ${json(extra)}`);
    }
    for (const { s, n } of R('aws_cloudwatch_log_group')) facts.push(`${n} retention=${s.retention_in_days} kms=${ref(s.kms_key_id)} removal=${s.skip_destroy ? 'retain' : 'delete'}`);
    for (const { s, p, n } of R('aws_cloudwatch_log_metric_filter')) {
      const metrics = p.metric_transformation.map((m) => ({ namespace: m.namespace, name: m.name, value: m.value, dimensions: m.dimensions ?? {} }));
      facts.push(`${n} logGroup=${`logGroup:${s.log_group_name}`} pattern=${p.pattern} metrics=${json(metrics)}`);
    }
    const configured = (x, attr) => (plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === x.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, ''))?.expressions ?? {})[attr] !== undefined;
    // A slot group's hooks are part of the group in CloudFormation: waiting for them is waiting for it.
    const dependsOn = (x) => (plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === x.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, ''))?.depends_on ?? [])
      .filter((d) => !d.startsWith('aws_autoscaling_lifecycle_hook.'))
      .map((d) => resources.filter((y) => y.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, '') === d && y.address.startsWith(`module.${layer}.`)).map(name)).flat().sort().join(',') || 'none';
    // What a resource waits for, without roles, policies, secret values and group memberships (as cdkFacts after()).
    // The guard's wait for the slot guard calls (landing E15b, GUARD_ORDER) is a fact of its own below.
    const afterOf = (x) => (plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === x.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, ''))?.depends_on ?? [])
      .filter((d) => !/^aws_(iam_role|iam_role_policy|secretsmanager_secret_version|iam_user_group_membership|autoscaling_lifecycle_hook)\./.test(d) && d !== 'aws_lambda_invocation.guard_slot')
      .map((d) => resources.filter((y) => y.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, '') === d && y.address.startsWith(`module.${layer}.`)).map(name)).flat().sort().join(',') || 'none';
    for (const { s, p, n, x } of R('aws_ecs_cluster')) {
      const exec = s.configuration?.[0]?.execute_command_configuration?.[0];
      facts.push(`${n} name=${p.name} settings=${json(Object.fromEntries((p.setting ?? []).map((y) => [y.name, y.value])))} exec=${exec ? `${ref(exec.kms_key_id)}/${exec.logging}` : 'none'} after=${dependsOn(x)}`);
    }
    for (const { s, p, n, x } of R('aws_ecs_cluster_capacity_providers')) {
      facts.push(`${n} cluster=${byName[s.cluster_name] ?? s.cluster_name} providers=${[...p.capacity_providers].sort().join(',')} default=${p.default_capacity_provider_strategy.map((y) => `${y.capacity_provider}:${y.weight}:${y.base}`).join(',')} after=${dependsOn(x)}`);
    }
    for (const { s, p, n, x } of R('aws_service_discovery_private_dns_namespace')) facts.push(`${n} name=${p.name} vpc=${ref(s.vpc)} "${p.description}" after=${dependsOn(x)}`);
    // Platform eks (landing E02): the cluster and its access entries (with their policy associations). Since landing
    // E04 the Cluster layer has no add-on, so the aws_eks_addon loop below finds none.
    for (const { s, p, n, x } of R('aws_eks_cluster')) {
      const v = s.vpc_config[0];
      facts.push(`${n} name=${p.name} version=${p.version} role=${ref(s.role_arn)} subnets=${v.subnet_ids.map(ref).sort().join(',')} groups=${v.security_group_ids.map(ref).sort().join(',')} public=${v.endpoint_public_access} private=${v.endpoint_private_access} publicCidrs=${v.endpoint_public_access ? v.public_access_cidrs.join(',') : 'none'}`);
      const cc = p.compute_config[0];
      facts.push(`${n} auth=${p.access_config[0].authentication_mode} creatorAdmin=${p.access_config[0].bootstrap_cluster_creator_admin_permissions} selfManagedAddons=${p.bootstrap_self_managed_addons} compute=${cc.enabled} nodePools=${json(cc.node_pools ?? [])} nodeRole=${cc.node_role_arn ?? 'none'} loadBalancing=${p.kubernetes_network_config[0].elastic_load_balancing[0].enabled} blockStorage=${p.storage_config[0].block_storage[0].enabled}`);
      facts.push(`${n} encryption=${s.encryption_config.map((e) => `${ref(e.provider[0].key_arn)}:${[...e.resources].join('+')}`).join(',')} logs=${[...p.enabled_cluster_log_types].sort().join(',')} support=${p.upgrade_policy[0].support_type} after=${afterOf(x)}`);
    }
    const associations = ofType(layer, 'aws_eks_access_policy_association').map((y) => y.values);
    for (const { s, p, n } of R('aws_eks_access_entry')) {
      const policies = associations.filter((y) => y.principal_arn === s.principal_arn).map((y) => `${y.policy_arn}@${y.access_scope[0].type}`).sort();
      facts.push(`${n} cluster=${p.cluster_name} principal=${ref(s.principal_arn)} type=${p.type} policies=${policies.join(',')} groups=${list(p.kubernetes_groups).join(',') || 'none'}`);
    }
    for (const { p, n, x } of R('aws_eks_addon')) {
      const resolve = p.resolve_conflicts_on_create === p.resolve_conflicts_on_update ? p.resolve_conflicts_on_create : `${p.resolve_conflicts_on_create}/${p.resolve_conflicts_on_update}`;
      // after= (landing E09b, E09-verify mutant W07): the add-on waits for the log groups it writes to.
      facts.push(`${n} cluster=${p.cluster_name} version=${p.addon_version} resolve=${resolve} preserve=${p.preserve} serviceAccountRole=${p.service_account_role_arn ?? 'none'} podIdentity=${list(p.pod_identity_association).length} configuration=${p.configuration_values ?? 'none'} after=${afterOf(x)}`);
    }
    const attachments = ofType(layer, 'aws_iam_role_policy_attachment').map((y) => y.values);
    for (const { s, p, n } of R('aws_iam_role')) {
      facts.push(`${n} managed=${attachments.filter((y) => y.role === s.name).map((y) => y.policy_arn).sort().join(',') || 'none'} "${p.description}"`);
      for (const st of JSON.parse(s.assume_role_policy).Statement) facts.push(`${n} trust ${statementDeep(st, ref)}`);
    }
    for (const { s } of R('aws_iam_role_policy')) for (const st of JSON.parse(s.policy).Statement) facts.push(`${ref(s.role)} policy ${statementDeep(st, iamRef)}`);
    for (const { s } of R('aws_iam_group_policy')) for (const st of JSON.parse(s.policy).Statement) facts.push(`${byName[s.group] ?? s.group} policy ${statementDeep(st, iamRef)}`);
    for (const { s, n } of R('aws_iam_instance_profile')) facts.push(`${n} roles=${byName[s.role] ?? s.role}`);
    for (const { s, p, n } of R('aws_launch_template')) {
      const ami = p.image_id.match(/^resolve:ssm:(.+)$/);
      const m = p.metadata_options[0];
      facts.push(`${n} ami=${ami ? `ssm:${ami[1]}` : p.image_id} type=${p.instance_type} profile=${ref(s.iam_instance_profile[0].arn)} metadata=${m.http_endpoint}/${m.http_tokens}/${m.http_put_response_hop_limit} monitoring=${p.monitoring?.[0]?.enabled ?? 'none'}`);
      if (ami) facts.push(`${n} ami resolved at launch`);
      const bool = (v) => (v === 'true' ? true : v === 'false' ? false : v);
      for (const b of p.block_device_mappings) facts.push(`${n} disk ${b.device_name} ${b.ebs[0].volume_size} GiB ${b.ebs[0].volume_type} encrypted=${bool(b.ebs[0].encrypted)} deleteOnTermination=${bool(b.ebs[0].delete_on_termination)} kms=${b.ebs[0].kms_key_id || 'aws/ebs'}`);
      for (const i of s.network_interfaces) facts.push(`${n} nic ${i.device_index} publicIp=${bool(i.associate_public_ip_address)} groups=${i.security_groups.map(ref).sort().join(',')} deleteOnTermination=${bool(i.delete_on_termination)}`);
      for (const t of p.tag_specifications) facts.push(`${n} launches ${t.resource_type} tagged ${json(t.tags)}`);
      facts.push(`${n} cloud-config sha256=${crypto.createHash('sha256').update(zlib.gunzipSync(Buffer.from(p.user_data, 'base64'))).digest('hex')}`);
    }
    for (const { s, p, n } of R('aws_lb')) {
      const logs = p.access_logs?.[0]?.enabled ? { 'access_logs.s3.enabled': 'true', 'access_logs.s3.bucket': ref(s.access_logs[0].bucket), 'access_logs.s3.prefix': p.access_logs[0].prefix } : {};
      const attributes = p.load_balancer_type === 'application'
        ? { 'deletion_protection.enabled': String(p.enable_deletion_protection), 'routing.http2.enabled': String(p.enable_http2), 'idle_timeout.timeout_seconds': String(p.idle_timeout), 'routing.http.drop_invalid_header_fields.enabled': String(p.drop_invalid_header_fields), ...logs }
        : { 'deletion_protection.enabled': String(p.enable_deletion_protection), 'load_balancing.cross_zone.enabled': String(p.enable_cross_zone_load_balancing) };
      facts.push(`${n} type=${p.load_balancer_type} scheme=${p.internal ? 'internal' : 'internet-facing'} ip=${p.ip_address_type} groups=${s.security_groups.map(ref).sort().join(',')} subnets=${s.subnets.map(ref).sort().join(',')} attributes=${json(attributes)}`);
    }
    for (const { s, p, n, x } of R('aws_lb_target_group')) {
      const h = p.health_check[0];
      facts.push(`${n} ${p.protocol}:${p.port} type=${p.target_type} vpc=${ref(s.vpc_id)} attributes=${json({ 'deregistration_delay.timeout_seconds': p.deregistration_delay, ...(configured(x, 'stickiness') ? { 'stickiness.enabled': String(p.stickiness[0].enabled) } : {}), ...(p.preserve_client_ip != null ? { 'preserve_client_ip.enabled': String(p.preserve_client_ip) } : {}) })} health=${h.protocol}:${h.port}${h.path ?? ''} every=${h.interval} timeout=${h.timeout ?? 'default'} healthy=${h.healthy_threshold} unhealthy=${h.unhealthy_threshold} codes=${h.matcher ?? 'default'}`);
    }
    const action = (a) => (a.type === 'fixed-response' ? `fixed-response:${a.fixed_response[0].status_code}:${a.fixed_response[0].content_type}:${a.fixed_response[0].message_body}`
      : a.type === 'redirect' ? `redirect:${a.redirect[0].protocol}:${a.redirect[0].port}:${a.redirect[0].status_code}` : `${a.type}:${ref(a.target_group_arn)}`);
    for (const { s, p, n } of R('aws_lb_listener')) {
      const hsts = p.routing_http_response_strict_transport_security_header_value;
      const attributes = hsts ? ` attributes=${json({ 'routing.http.response.strict_transport_security.header_value': hsts })}` : '';
      facts.push(`${n} lb=${ref(s.load_balancer_arn)} ${p.protocol}:${p.port} certificates=${s.certificate_arn ? ref(s.certificate_arn) : 'none'} policy=${p.ssl_policy || 'none'} default=${s.default_action.map(action).join(',')}${attributes}`);
    }
    for (const { s, n } of R('aws_lb_listener_certificate')) facts.push(`${n} listener=${ref(s.listener_arn)} certificates=${ref(s.certificate_arn)}`);
    const validations = ofType(layer, 'aws_route53_record').filter((y) => /_validation(\[|$)/.test(y.address));
    const layerHcl = hclBlocks(path.join(ROOT, 'terraform', 'modules', layer));
    for (const { s, p, n } of R('aws_acm_certificate')) {
      // Each validation record by the name ACM asked for one of the certificate's names.
      const records = (s.domain_validation_options ?? []).map((o) => [o, validations.find((y) => y.values.name === o.resource_record_name)]).filter(([, y]) => y);
      const zones = records.map(([o, y]) => `${o.domain_name}@${y.values.zone_id}`).sort();
      facts.push(`${n} domain=${p.domain_name} alternatives=${list(p.subject_alternative_names).filter((d) => d !== p.domain_name).join(',') || 'none'} validation=${p.validation_method} zone=${zones.join(',')} name=${p.tags?.Name}`);
      // Its TTL, and whether a teardown leaves it in the zone (lifecycle destroy = false), as CloudFormation does.
      for (const [, y] of records) {
        const kept = layerHcl[`${y.type}.${y.name}`]?.['lifecycle.destroy'] === 'false';
        facts.push(`${n} validated by a record ${y.values.type} in ${y.values.zone_id} ttl=${y.values.ttl} ${kept ? 'kept' : 'deleted'} on teardown and aws_acm_certificate_validation`);
      }
    }
    for (const { s, p, n, x } of R('aws_route53_record')) {
      if (validations.includes(x) || /\.dkim\[\d\]$/.test(x.address)) continue;
      const a = s.alias?.[0];
      facts.push(`${n} zone=${ref(s.zone_id)} ${p.type} ${p.name.replace(/\.$/, '')} alias=${a ? `${a.name.replace(/^(dualstack\.)?(.*)$/, (all, pre, dns) => `${pre ?? ''}${byDns[dns] ?? dns}`)}@${ref(a.zone_id)} evaluate=${a.evaluate_target_health}` : 'none'}`);
    }
    for (const { s, p, n } of R('aws_autoscaling_group')) {
      const lt = s.launch_template[0];
      const template = ofType(layer, 'aws_launch_template').find((y) => y.values.id === lt.id);
      facts.push(`${n} size=${p.min_size}-${p.max_size} desired=${p.desired_capacity ?? 'none'} subnets=${s.vpc_zone_identifier.map(ref).sort().join(',')} health=${p.health_check_type}${p.health_check_type === 'ELB' ? `/grace=${p.health_check_grace_period}` : ''} template=${ref(lt.id)}@${template && String(lt.version) === String(template.values.latest_version) ? 'latest' : lt.version} targetGroups=${list(s.target_group_arns).map(ref).sort().join(',')} protectFromScaleIn=${p.protect_from_scale_in}`);
      facts.push(`${n} tags ${json(Object.fromEntries((p.tag ?? []).map((t) => [t.key, `${t.value} propagate=${t.propagate_at_launch}`])))}`);
      // The hooks are aws_autoscaling_lifecycle_hook resources of the group, and initial_lifecycle_hook (read
      // only at creation) puts exactly the same ones; a difference between the two is a fact of its own.
      const hook = (h) => `${h.name} ${h.lifecycle_transition} heartbeat=${h.heartbeat_timeout} default=${h.default_result}`;
      const managed = ofType(layer, 'aws_autoscaling_lifecycle_hook').filter((y) => y.values.autoscaling_group_name === s.name).map((y) => hook(planned[y.address] ?? y.values)).sort();
      for (const h of managed) facts.push(`${n} hook ${h}`);
      const initial = (p.initial_lifecycle_hook ?? []).map(hook).sort();
      if (json(initial) !== json(managed)) facts.push(`${n} initial hooks ${json(initial)} differ from the managed ${json(managed)}`);
      const refresh = p.instance_refresh?.[0];
      const prefs = refresh?.preferences?.[0] ?? {};
      facts.push(`${n} refresh=${refresh ? `${refresh.strategy} healthy=${prefs.min_healthy_percentage}-${prefs.max_healthy_percentage} warmup=${prefs.instance_warmup} skipMatching=${prefs.skip_matching}` : 'none'}`);
      const pool = p.warm_pool?.[0];
      facts.push(`${n} warmPool=${pool ? `${pool.pool_state}:${pool.min_size}:${pool.max_group_prepared_capacity}` : 'none'}`);
      if (/^g\d+-\d+:/.test(n)) facts.push(`${n} name prefix=${p.name_prefix?.startsWith(`Bbb-${CONFIG_NAME}-Media-`) ? `Bbb-${CONFIG_NAME}-Media-` : p.name ?? p.name_prefix ?? 'none'}`);
    }
    for (const { s, p, n } of R('aws_lb_listener_rule')) {
      const paths = p.condition.flatMap((c) => c.path_pattern?.[0]?.values ?? []).sort();
      facts.push(`${n} listener=${ref(s.listener_arn)} priority=${p.priority} hosts=${p.condition.flatMap((c) => c.host_header?.[0]?.values ?? []).join(',')}${paths.length ? ` paths=${paths.join(',')}` : ''} actions=${s.action.map(action).join(',')}`);
    }
    for (const { s, p, n, x } of R('aws_lambda_function')) {
      facts.push(`${n} runtime=${p.runtime} architectures=${list(p.architectures).join(',')} handler=${p.handler} memory=${p.memory_size} timeout=${p.timeout} reserved=${p.reserved_concurrent_executions} role=${ref(s.role)} logGroup=${byValue[s.logging_config?.[0]?.log_group] ?? 'none'} environment=${environment(deep(s.environment?.[0]?.variables ?? {}, refText))} "${p.description}"`);
      const v = s.vpc_config?.[0];
      facts.push(`${n} vpc=${v ? `${v.subnet_ids.map(ref).sort().join(',')}/${v.security_group_ids.map(ref).sort().join(',')}` : 'none'} fileSystems=${list(s.file_system_config).map((f) => `${ref(f.arn)}@${f.local_mount_path}`).join(',') || 'none'}`);
      facts.push(`${n} after=${dependsOn(x)}`);
      facts.push(`${n} code sha256=${Buffer.from(p.source_code_hash, 'base64').toString('hex')}`);
    }
    for (const { s, p, n } of R('aws_lambda_function_event_invoke_config')) facts.push(`${n} function=${byName[s.function_name] ?? s.function_name} qualifier=${p.qualifier} retries=${p.maximum_retry_attempts} maxAge=${p.maximum_event_age_in_seconds ?? 'none'}`);
    for (const { s, n, x } of R('aws_lambda_invocation')) {
      const input = deep(JSON.parse(s.input), refText);
      if (n === 'k8s:Apply') facts.push(...manifestFacts(n, input, refText));
      // Landing E05: a value inside a text of a Frontend manifest (an ARN in the secrets' JSON, the EFS volume handle)
      // is {name}, as CDK's Fn::Join writes it.
      if (/^fe:K8sApply\w+$/.test(n) || /^(g\d+|turn):K8sApply$/.test(n)) facts.push(...manifestFacts(n, input, (v) => (typeof v !== 'string' || byValue[v] !== undefined ? refText(v)
        : Object.entries(byValue).filter(([k]) => k.length >= 8 && v.includes(k)).sort(([a], [b]) => b.length - a.length).reduce((t, [k, nm]) => t.split(k).join(`{${nm}}`), refText(v)))));
      if (/^g\d+:K8sApply$/.test(n)) facts.push(`${n} function=${byName[s.function_name] ?? s.function_name} input=${json(input)}`, `${n} after=${afterOf(x)}`);
      else facts.push(`${n} function=${byName[s.function_name] ?? s.function_name} input=${json(input)} after=${afterOf(x)}`);
      // Landing E09: the role policies an applier call waits for, as on the CDK side.
      if (n === 'k8s:Apply' || /^fe:K8sApply\w+$/.test(n) || /^(g\d+|turn):K8sApply$/.test(n)) {
        const policies = (plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === x.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, ''))?.depends_on ?? [])
          .filter((d) => /^aws_iam_role_policy\./.test(d))
          .map((d) => resources.filter((y) => y.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, '') === d && y.address.startsWith(`module.${layer}.`)).map(name)).flat().sort().join(',') || 'none';
        facts.push(`${n} after policies=${policies}`);
      }
      if (n === 'guard:HelperGuard') facts.push(`${n} on delete refuses while a slot runs (no stack to read), unless the apply before wrote TeardownUntil`);
      // Landing E15b: what a slot's guard call waits for among the resources after= leaves out (the role policies of the
      // generations, the termination hooks): their destroy comes after its delete only through depends_on.
      if (/^guard:Slotg\d+-\d+$/.test(n)) {
        const hidden = (plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === 'aws_lambda_invocation.guard_slot')?.depends_on ?? [])
          .filter((d) => /^aws_(iam_role_policy|iam_role_policy_attachment|autoscaling_lifecycle_hook)\./.test(d))
          .map((d) => resources.filter((y) => y.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, '') === d && y.address.startsWith(`module.${layer}.`)).map(name)).flat().sort().join(',') || 'none';
        facts.push(`${n} after hooks and policies=${hidden}`);
      }
      if (n === 'guard:HelperGuard' && (plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === 'aws_lambda_invocation.guard')?.depends_on ?? []).includes('aws_lambda_invocation.guard_slot')) {
        facts.push(`${n} after slot guard calls=${resources.filter((y) => /\.guard_slot\[/.test(y.address) && y.address.startsWith(`module.${layer}.`)).map(name).sort().join(',') || 'none'}`);
      }
    }
    for (const { s, p, n } of R('aws_ecs_task_definition')) {
      const volumes = (s.volume ?? []).map((v) => { const e = v.efs_volume_configuration?.[0]; return clean({ name: v.name, host: v.host_path || null, efs: e && {
        fileSystem: ref(e.file_system_id), transit: e.transit_encryption, accessPoint: ref(e.authorization_config?.[0]?.access_point_id), iam: e.authorization_config?.[0]?.iam } }); })
        .sort((a, b) => a.name.localeCompare(b.name));
      facts.push(`${n} family=${p.family} network=${p.network_mode} compatibilities=${list(p.requires_compatibilities).join(',')} execution=${ref(s.execution_role_arn)} task=${ref(s.task_role_arn)} volumes=${json(volumes)}`);
      if (list(p.requires_compatibilities).includes('FARGATE')) facts.push(`${n} fargate cpu=${p.cpu} memory=${p.memory} platform=${p.runtime_platform?.[0]?.cpu_architecture}/${p.runtime_platform?.[0]?.operating_system_family}`);
      for (const c of JSON.parse(s.container_definitions)) facts.push(`${n} container ${c.name} ${json(clean(deep(c, refText)))}`);
    }
    for (const { s, p, n, x } of R('aws_ecs_service')) {
      facts.push(`${n} cluster=${ref(s.cluster)} task=${ref(s.task_definition)} launch=${p.launch_type} strategy=${p.scheduling_strategy} desired=${p.scheduling_strategy === 'DAEMON' ? 'none' : p.desired_count} deployment=${p.deployment_minimum_healthy_percent}-${p.deployment_maximum_percent} exec=${p.enable_execute_command} managedTags=${p.enable_ecs_managed_tags} propagate=${p.propagate_tags} placement=${json((p.placement_constraints ?? []).map((c) => ({ expression: c.expression, type: c.type })))} loadBalancers=${list(p.load_balancer).length}`);
      const vpc = s.network_configuration?.[0];
      if (/^g\d+-\d+:/.test(n)) facts.push(`${n} after stored default.pdf=${(plan.configuration.root_module.module_calls[layer].module.resources.find((c) => c.address === x.address.replace(/^module\.\w+\./, '').replace(/\[.*\]$/, ''))?.depends_on ?? []).includes('aws_lambda_invocation.default_presentation')}`);
      if (!vpc) continue;
      const sc = s.service_connect_configuration?.[0];
      const connect = sc && clean({ enabled: sc.enabled, namespace: ref(sc.namespace), log: sc.log_configuration?.[0] && { driver: sc.log_configuration[0].log_driver, options: deep(sc.log_configuration[0].options, refText) },
        services: (sc.service ?? []).map((v) => ({ port: v.port_name, discovery: v.discovery_name, aliases: v.client_alias.map((c) => `${c.dns_name}:${c.port}`) })) });
      const breaker = p.deployment_circuit_breaker?.[0];
      facts.push(`${n} fargate platform=${p.platform_version} providers=${p.capacity_provider_strategy.map((c) => `${c.capacity_provider}:${c.weight}:${c.base}`).join(',')} circuitBreaker=${breaker?.enable}/${breaker?.rollback} grace=${p.health_check_grace_period_seconds ?? 'none'} subnets=${vpc.subnets.map(ref).sort().join(',')} groups=${vpc.security_groups.map(ref).sort().join(',')} publicIp=${vpc.assign_public_ip ? 'ENABLED' : 'DISABLED'} targets=${list(s.load_balancer).map((l) => `${l.container_name}:${l.container_port}->${ref(l.target_group_arn)}`).sort().join(',') || 'none'} serviceConnect=${connect ? json(connect) : 'none'}`);
      facts.push(`${n} after=${afterOf(x)}`);
    }
    if (layer === 'frontend') facts.push(...terraformFrontendFacts({ resources, planned, ref, byName, name }));
    // The recording worker's facts of cdkFacts (landing S1-06c).
    if (layer === 'media') {
      // A queue's redrive policy is a resource of its own in Terraform, a property of the queue in CloudFormation.
      const redrives = ofType(layer, 'aws_sqs_queue_redrive_policy').map((y) => y.values);
      for (const { s, p, n } of R('aws_sqs_queue')) {
        const redrive = redrives.find((y) => y.queue_url === s.url)?.redrive_policy;
        facts.push(`${n} name=${p.name} fifo=${p.fifo_queue} sse=${p.sqs_managed_sse_enabled} kms=${s.kms_master_key_id ? ref(s.kms_master_key_id) : 'none'} retention=${p.message_retention_seconds} visibility=${p.visibility_timeout_seconds} dedup=${p.content_based_deduplication} redrive=${redrive ? json(deep(JSON.parse(redrive), refText)) : 'none'}`);
      }
      for (const { s } of R('aws_sqs_queue_policy')) for (const st of JSON.parse(s.policy).Statement) facts.push(`${ref(s.queue_url)} queue policy ${statementDeep(st, ref)}`);
      for (const { s, p, n } of R('aws_lambda_event_source_mapping')) facts.push(`${n} function=${ref(s.function_name)} source=${ref(s.event_source_arn)} batch=${p.batch_size} responses=${list(p.function_response_types).join(',') || 'none'} maxConcurrency=${p.scaling_config?.[0]?.maximum_concurrency ?? 'none'}`);
      const targets = ofType(layer, 'aws_cloudwatch_event_target').map((y) => y.values);
      for (const { s, p, n } of R('aws_cloudwatch_event_rule')) {
        facts.push(`${n} pattern=${s.event_pattern ? json(deep(JSON.parse(s.event_pattern), refText)) : 'none'} schedule=${p.schedule_expression || 'none'} bus=${p.event_bus_name} state=${p.state} "${p.description}"`);
        for (const g of targets.filter((y) => y.rule === s.name)) facts.push(`${n} target ${g.target_id} ${ref(g.arn)} retry=${g.retry_policy?.[0]?.maximum_retry_attempts}/${g.retry_policy?.[0]?.maximum_event_age_in_seconds} input=${g.input || 'none'} role=${g.role_arn ? ref(g.role_arn) : 'none'}`);
      }
      for (const { s, p, n } of R('aws_lambda_permission')) facts.push(`${n} ${p.action} function=${ref(s.function_name)} principal=${p.principal} source=${ref(s.source_arn)} sourceAccount=${p.source_account ?? 'none'}`);
    }
    // The Scaler facts of cdkScalerFacts.
    if (layer === 'scaler') {
      for (const { s, p, n } of R('aws_sns_topic')) facts.push(`${n} displayName=${p.display_name} kms=${ref(s.kms_master_key_id)} fifo=${p.fifo_topic}`);
      for (const { s } of R('aws_sns_topic_policy')) for (const st of JSON.parse(s.policy).Statement) facts.push(`${ref(s.arn)} topic policy ${statementDeep(st, ref)}`);
      for (const { s, p, n } of R('aws_sns_topic_subscription')) facts.push(`${n} topic=${ref(s.topic_arn)} ${p.protocol}:${p.endpoint}`);
      for (const { p, n } of R('aws_scheduler_schedule_group')) facts.push(`${n} name=${p.name}`);
      for (const { s, p, n, x } of R('aws_scheduler_schedule')) {
        const g = p.target[0].retry_policy[0];
        facts.push(`${n} group=${s.group_name} expression=${p.schedule_expression} timeZone=${p.schedule_expression_timezone} window=${p.flexible_time_window[0].mode} state=${p.state} target=${ref(s.target[0].arn)} role=${ref(s.target[0].role_arn)} input=${json(JSON.parse(p.target[0].input))} retry=${g.maximum_retry_attempts}/${g.maximum_event_age_in_seconds} "${p.description}"`);
        facts.push(`${n} after=${dependsOn(x)}`);
      }
      const targets = ofType(layer, 'aws_cloudwatch_event_target').map((y) => y.values);
      for (const { s, p, n } of R('aws_cloudwatch_event_rule')) {
        facts.push(`${n} pattern=${json(JSON.parse(p.event_pattern))} schedule=${p.schedule_expression || 'none'} bus=${p.event_bus_name} state=${p.state} "${p.description}"`);
        for (const g of targets.filter((y) => y.rule === s.name)) facts.push(`${n} target ${g.target_id} ${ref(g.arn)} retry=${g.retry_policy?.[0]?.maximum_retry_attempts}/${g.retry_policy?.[0]?.maximum_event_age_in_seconds} input=${g.input || 'none'} role=${g.role_arn ? ref(g.role_arn) : 'none'}`);
      }
      for (const { s, p, n } of R('aws_lambda_permission')) facts.push(`${n} ${p.action} function=${ref(s.function_name)} principal=${p.principal} source=${ref(s.source_arn)} sourceAccount=${p.source_account ?? 'none'}`);
      // A dimension value by its name, as CloudFormation names it: a function or service by its name
      // (byName), a Valkey node by its replication group (<id>-001 as {cache}-001), a load balancer or target group by
      // its full name; a cluster name or Aurora identifier stays a literal in both forms (byName reads bbb-<stage> as the
      // ECS cluster).
      const dimension = (k, v, brace = false) => {
        const node = typeof v === 'string' && k === 'CacheClusterId' && v.match(/^(.+)-(\d{3})$/);
        if (node && byValue[node[1]]) return `{${byValue[node[1]]}}-${node[2]}`;
        const named = ['FunctionName', 'ServiceName', 'AutoScalingGroupName'].includes(k) ? byName[v] : ['LoadBalancer', 'TargetGroup'].includes(k) ? byValue[v] : undefined;
        return named === undefined ? v : brace ? `{${named}}` : named;
      };
      for (const { s, p, n } of R('aws_cloudwatch_metric_alarm')) {
        const actions = (a) => list(a).map(ref).sort().join(',') || 'none';
        const m0 = (q) => q.metric?.[0];
        const math = queries(list(s.metric_query).map((q) => ({ id: q.id, expression: q.expression || undefined, returnData: q.return_data, namespace: m0(q)?.namespace, metric: m0(q)?.metric_name,
          dimensions: Object.entries(m0(q)?.dimensions ?? {}), stat: m0(q)?.stat, period: m0(q)?.period })), (k, v) => dimension(k, v));
        const u = (v) => v ?? undefined;
        facts.push(`${n} name=${p.alarm_name} metric=${u(p.namespace)}/${u(p.metric_name)} dimensions=${json(Object.fromEntries(Object.entries(s.dimensions ?? {}).map(([k, v]) => [k, dimension(k, v)])))} statistic=${u(p.statistic)} period=${u(p.period)} threshold=${p.threshold} operator=${p.comparison_operator} periods=${p.evaluation_periods} datapoints=${p.datapoints_to_alarm ?? 'none'} missing=${p.treat_missing_data} alarm=${actions(s.alarm_actions)} insufficient=${actions(s.insufficient_data_actions)} ok=${actions(s.ok_actions)} enabled=${p.actions_enabled} metrics=${math} "${p.alarm_description}"`);
      }
      for (const { s, n } of R('aws_cloudwatch_dashboard')) facts.push(`${n} name=${s.dashboard_name}`, ...dashboardWidgets(n, JSON.parse(s.dashboard_body), (k, v) => dimension(k, v, true)));
    }
    facts.push(`inputs ${layer}<-${inputs(layer).join(',')}`);
  }
  if (!variant.layers.includes('network')) return facts;

  // Network
  const vpc = one('network', 'aws_vpc');
  facts.push(`vpc cidr=${vpc.cidr_block} dnsSupport=${vpc.enable_dns_support} dnsHostnames=${vpc.enable_dns_hostnames} tenancy=${vpc.instance_tenancy}`);
  for (const g of ofType('network', 'aws_internet_gateway')) facts.push(`igw attached=${ref(g.values.vpc_id)}`);
  const tableOf = {};
  for (const a of ofType('network', 'aws_route_table_association')) (tableOf[a.values.route_table_id] ??= []).push(ref(a.values.subnet_id));
  for (const s of ofType('network', 'aws_subnet')) {
    const table = Object.keys(tableOf).find((t) => tableOf[t].includes(name(s)));
    const routes = [...ofType('network', 'aws_route').filter((r) => r.values.route_table_id === table)
      .map((r) => `${r.values.destination_cidr_block}->${ref(r.values.gateway_id || r.values.nat_gateway_id)}`)];
    const t = resources.find((r) => r.values?.id === table);
    for (const r of t?.values?.route ?? []) routes.push(`${r.cidr_block}->${ref(r.gateway_id || r.nat_gateway_id)}`);
    facts.push(`${name(s)} az=${s.values.availability_zone} cidr=${s.values.cidr_block} mapPublicIpOnLaunch=${s.values.map_public_ip_on_launch} routeTable=${tableOf[table]?.join(',')} routes=${routes.sort().join(',') || 'none'}`);
  }
  for (const e of ofType('network', 'aws_vpc_endpoint')) {
    const v = e.values;
    if (v.vpc_endpoint_type === 'Interface') {
      facts.push(`endpoint ${v.service_name} type=Interface vpc=${ref(v.vpc_id)} subnets=${v.subnet_ids.map(ref).sort().join(',')} securityGroups=${v.security_group_ids.map(ref).sort().join(',')} privateDns=${v.private_dns_enabled}`);
      for (const s of v.policy ? JSON.parse(v.policy).Statement : []) facts.push(`endpoint ${v.service_name} policy ${statementDeep(s, ref)}`);
      if (!v.policy) facts.push(`endpoint ${v.service_name} policy none`);
    } else facts.push(`endpoint ${v.service_name} type=${v.vpc_endpoint_type} vpc=${ref(v.vpc_id)} routeTablesOf=${v.route_table_ids.map((t) => tableOf[t].join(',')).sort().join(',')}`);
  }
  // Terraform never writes an entry (ignore_changes), like the template; removal: deleted with the layer.
  for (const l of ofType('network', 'aws_ec2_managed_prefix_list')) {
    const v = l.values;
    facts.push(`prefixList ${name(l)} name=${v.name} family=${v.address_family} maxEntries=${v.max_entries} entries=${(v.entry ?? []).map((e) => e.cidr).join(',') || 'none'} removal=delete`);
  }
  for (const x of ofType('network', 'aws_vpc_block_public_access_exclusion')) {
    const v = x.values;
    facts.push(`bpaExclusion subnet=${v.subnet_id ? ref(v.subnet_id) : 'none'} vpc=${v.vpc_id ? ref(v.vpc_id) : 'none'} mode=${v.internet_gateway_exclusion_mode}`);
  }
  const peer = (v) => (v.cidr_ipv4 ? `cidr:${v.cidr_ipv4}` : v.cidr_ipv6 ? `cidr6:${v.cidr_ipv6}` : ref(v.prefix_list_id ?? v.referenced_security_group_id));
  const egress = {};
  for (const g of ofType('network', 'aws_security_group')) {
    const group = name(g).slice(3);
    egress[group] = [];
    facts.push(`group sg:${group} vpc=${ref(g.values.vpc_id)} "${g.values.description}"`);
    // Inline rules, if any were written in the group (none today).
    for (const i of g.values.ingress ?? []) facts.push(`ingress sg:${group} inline ${json(i)}`);
    for (const i of g.values.egress ?? []) egress[group].push(`egress sg:${group} inline ${json(i)}`);
  }
  for (const r of ofType('network', 'aws_vpc_security_group_ingress_rule')) {
    const v = r.values;
    facts.push(rule('ingress', ref(v.security_group_id).slice(3), v.ip_protocol, v.from_port, v.to_port, peer(v), v.description));
  }
  for (const r of ofType('network', 'aws_vpc_security_group_egress_rule')) {
    const v = r.values;
    (egress[ref(v.security_group_id).slice(3)] ??= []).push(rule('egress', ref(v.security_group_id).slice(3), v.ip_protocol, v.from_port, v.to_port, peer(v), v.description));
  }
  // Terraform removes the allow-all rule AWS adds to a new group, so a group without a rule has no way out.
  for (const [group, rules] of Object.entries(egress)) facts.push(...(rules.length ? rules : [`egress sg:${group} none`]));

  // Data
  const hcl = hclBlocks(path.join(ROOT, 'terraform', 'modules', 'data'));
  const locals = (n) => hclLocalMap(path.join(ROOT, 'terraform', 'modules', 'data'), n);
  const key = one('data', 'aws_kms_key');
  facts.push(`key rotation=${key.enable_key_rotation} pendingWindowDays=${key.deletion_window_in_days} removal=delete "${key.description}"`);
  // A principal that is a role of the layer (platform eks: the EKS cluster role) by its name, as cdkFacts.
  const keyPrincipal = (p) => (typeof p?.AWS === 'string' && byValue[p.AWS] ? { AWS: byValue[p.AWS] } : p);
  for (const s of JSON.parse(key.policy).Statement) facts.push(`key policy ${statement({ ...s, Principal: keyPrincipal(s.Principal) }, (x) => x)}`);
  for (const a of ofType('data', 'aws_kms_alias')) facts.push(`alias ${a.values.name} -> ${ref(a.values.target_key_id)}`);
  for (const g of ofType('data', 'aws_cloudwatch_log_group')) facts.push(`${name(g)} retention=${g.values.retention_in_days} kms=${ref(g.values.kms_key_id)} removal=${g.values.skip_destroy ? 'retain' : 'delete'}`);
  for (const f of ofType('data', 'aws_flow_log')) {
    const v = f.values;
    const target = v.vpc_id ? `vpc:${ref(v.vpc_id)}` : v.subnet_id ? `subnet:${ref(v.subnet_id)}` : `eni:${ref(v.eni_id)}`;
    facts.push(`flowLog resource=${target} traffic=${v.traffic_type} maxAggregation=${v.max_aggregation_interval} type=${v.log_destination_type} destination=${ref(v.log_destination)} role=${ref(v.iam_role_arn)}`);
  }
  for (const r of ofType('data', 'aws_iam_role')) for (const s of JSON.parse(r.values.assume_role_policy).Statement) facts.push(`${name(r)} trust ${statement(s, (x) => x)}`);
  for (const r of ofType('data', 'aws_iam_role')) facts.push(`${name(r)} managed=${ofType('data', 'aws_iam_role_policy_attachment').filter((y) => y.values.role === r.values.name).map((y) => y.values.policy_arn).sort().join(',') || 'none'}`);
  for (const p of ofType('data', 'aws_iam_role_policy')) {
    const role = ofType('data', 'aws_iam_role').find((r) => r.values.id === p.values.role || r.values.name === p.values.role);
    for (const s of JSON.parse(p.values.policy).Statement) facts.push(`${role ? name(role) : `tf:${p.values.role}`} policy ${statement(s, iamRef)}`);
  }

  // Secrets: the value is write-only, so its form is read from the HCL of the version resource and its ephemeral source.
  const generatedMap = locals('generated');
  const appDatabases = locals('app_databases');
  const valkeyDatabases = locals('valkey_databases');
  const ephemeralSecret = (n) => {
    const id = hcl[`ephemeral.aws_secretsmanager_secret_version.${n}`]?.secret_id?.match(/^aws_secretsmanager_secret_version\.(\w+)\["(\w+)"\]\.secret_id$/);
    return id ? `{secret:${{ generated: 'generated', redis_url: 'redisUrl', database_user: 'databaseUser' }[id[1]] ?? id[1]}.${id[2]}}` : `{unparsed ephemeral ${n}}`;
  };
  const randomValue = (eph, k, template) => {
    const b = hcl[`ephemeral.random_password.${eph}`];
    if (!b) return `unparsed(random ${eph})`;
    const length = b.length === 'each.value.length' ? generatedMap[k]?.length : Number(b.length);
    const lettersDigits = b.special === 'false' && !b.override_special && b.upper !== 'false' && b.lower !== 'false' && b.numeric !== 'false';
    const eachType = ['min_upper', 'min_lower', 'min_numeric'].every((m) => Number(b[m]) >= 1);
    return `generated(length=${length},letters+digits=${lettersDigits},eachType=${eachType}${template ? `,template=${json(template)},key=password` : ''})`;
  };
  const cache = one('data', 'aws_elasticache_replication_group');
  const wo = (text, k) => {
    let m = text.match(/^ephemeral\.random_password\.(\w+)\[each\.key\]\.result$/);
    if (m) return randomValue(m[1], k);
    m = text.match(/^jsonencode\(\{ username = each\.value\.user, password = ephemeral\.random_password\.(\w+)\[each\.key\]\.result \}\)$/);
    if (m) return randomValue(m[1], k, { username: appDatabases[k].user });
    m = text.match(/^"(.*)"$/);
    if (m) {
      return m[1].replace(/\$\{([^}]+)\}/g, (all, e) => {
        const eph = e.match(/^ephemeral\.aws_secretsmanager_secret_version\.(\w+)\.secret_string$/);
        if (eph) return ephemeralSecret(eph[1]);
        if (e === 'aws_elasticache_replication_group.this.primary_endpoint_address') return '{cache.PrimaryEndPoint.Address}';
        if (e === 'var.network.ports.valkey') return String(cache.port);
        if (e === 'each.value') return String(valkeyDatabases[k]);
        return `{unparsed ${e}}`;
      });
    }
    return `unparsed(${text})`;
  };
  const storedSecret = [];
  for (const s of ofType('data', 'aws_secretsmanager_secret')) {
    const version = ofType('data', 'aws_secretsmanager_secret_version').find((x) => x.values.secret_id === s.values.id);
    const block = hcl[`aws_secretsmanager_secret_version.${version?.name}`];
    let value = 'none';
    if (version) {
      const v = version.values;
      if (v.secret_string !== null || v.secret_binary !== null || !block?.secret_string_wo || v.secret_string_wo_version === null) storedSecret.push(name(s));
      value = block?.secret_string_wo ? wo(block.secret_string_wo, version.index) : 'not write-only';
    }
    facts.push(`${name(s)} kms=${ref(s.values.kms_key_id)} removal=${s.values.recovery_window_in_days === 0 ? 'delete' : 'retain'} value=${value} "${s.values.description}"`);
  }
  const pg = one('data', 'aws_rds_cluster_parameter_group');
  const sng = one('data', 'aws_db_subnet_group');
  const c = one('data', 'aws_rds_cluster');
  if (c.master_password !== null || c.manage_master_user_password !== true) storedSecret.push('database');
  const dependsOn = (addr) => plan.configuration.root_module.module_calls.data.module.resources.find((r) => r.address === addr)?.depends_on ?? [];
  const after = (addr, map) => dependsOn(addr).flatMap(map).sort().join(',') || 'none';
  facts.push(`database identifier=${c.cluster_identifier} engine=${c.engine} version=${c.engine_version} port=${c.port} storageType=${c.storage_type || 'aurora'} encrypted=${c.storage_encrypted} kms=${ref(c.kms_key_id)}`);
  facts.push(`database adminUser=${c.master_username} managedPassword=${c.manage_master_user_password} adminSecretKms=${ref(c.master_user_secret_kms_key_id)} dataApi=${c.enable_http_endpoint} iamAuth=${c.iam_database_authentication_enabled}`);
  facts.push(`database serverlessV2 min=${c.serverlessv2_scaling_configuration[0].min_capacity} max=${c.serverlessv2_scaling_configuration[0].max_capacity} backupRetention=${c.backup_retention_period} backupWindow=${c.preferred_backup_window} maintenanceWindow=${c.preferred_maintenance_window} copyTagsToSnapshot=${c.copy_tags_to_snapshot} logs=${c.enabled_cloudwatch_logs_exports.join(',')}`);
  facts.push(`database deletionProtection=${c.deletion_protection} removal=delete finalSnapshot=${c.skip_final_snapshot ? 'no' : 'yes'} after=${after('aws_rds_cluster.this', (d) => (d === 'aws_cloudwatch_log_group.this' ? ofType('data', 'aws_cloudwatch_log_group').filter((g) => g.values.name.startsWith('/aws/rds/')).map(name) : [d]))}`);
  facts.push(`database allowMajorVersionUpgrade=${c.allow_major_version_upgrade}`);
  facts.push(`database parameters family=${pg.family} ${json(Object.fromEntries(pg.parameter.map((p) => [p.name, p.value])))} "${pg.description}"`);
  facts.push(`database subnets=${sng.subnet_ids.map(ref).sort().join(',')} securityGroups=${c.vpc_security_group_ids.map(ref).join(',')} "${sng.description}"`);
  for (const i of ofType('data', 'aws_rds_cluster_instance')) {
    const v = i.values;
    facts.push(`${name(i)} cluster=${ref(v.cluster_identifier)} class=${v.instance_class} engine=${v.engine} public=${v.publicly_accessible} autoMinorVersionUpgrade=${v.auto_minor_version_upgrade} performanceInsights=${v.performance_insights_enabled} kms=${ref(v.performance_insights_kms_key_id)} retention=${v.performance_insights_retention_period} promotionTier=${v.promotion_tier} after=${after(`aws_rds_cluster_instance.${i.name}`, (d) => [d.replace('aws_rds_cluster_instance.', 'instance:')])}`);
  }
  const csg = one('data', 'aws_elasticache_subnet_group');
  const auth = hcl['aws_elasticache_replication_group.this']?.auth_token_wo;
  const token = auth ? wo(`"\${${auth}}"`) : 'not write-only';
  if (cache.auth_token !== null || !auth || cache.auth_token_wo_version === null) storedSecret.push('cache');
  facts.push(`cache engine=${cache.engine} version=${cache.engine_version} parameterGroup=${cache.parameter_group_name} nodeType=${cache.node_type} port=${cache.port} network=${cache.network_type} ipDiscovery=${cache.ip_discovery} "${cache.description}"`);
  facts.push(`cache nodes=${cache.num_cache_clusters} zones=${cache.preferred_cache_cluster_azs.join(',')} failover=${cache.automatic_failover_enabled} multiAz=${cache.multi_az_enabled}`);
  facts.push(`cache atRest=${cache.at_rest_encryption_enabled} kms=${ref(cache.kms_key_id)} transit=${cache.transit_encryption_enabled} mode=${cache.transit_encryption_mode} auth=${token}`);
  facts.push(`cache snapshots=${cache.snapshot_retention_limit} snapshotWindow=${cache.snapshot_window} maintenanceWindow=${cache.maintenance_window} autoMinorVersionUpgrade=${cache.auto_minor_version_upgrade} removal=delete finalSnapshot=${cache.final_snapshot_identifier ? 'yes' : 'no'}`);
  facts.push(`cache subnets=${csg.subnet_ids.map(ref).sort().join(',')} securityGroups=${cache.security_group_ids.map(ref).join(',')} "${csg.description}"`);
  const e = one('data', 'aws_efs_file_system');
  const backup = one('data', 'aws_efs_backup_policy');
  const policy = one('data', 'aws_efs_file_system_policy');
  facts.push(`fileSystem encrypted=${e.encrypted} kms=${ref(e.kms_key_id)} performance=${e.performance_mode} throughput=${e.throughput_mode} lifecycle=${json(e.lifecycle_policy.map((l) => Object.fromEntries(Object.entries({ TransitionToIA: l.transition_to_ia, TransitionToPrimaryStorageClass: l.transition_to_primary_storage_class, TransitionToArchive: l.transition_to_archive }).filter(([, x]) => x))))} backup=${backup.backup_policy?.[0]?.status} removal=delete`);
  for (const s of JSON.parse(policy.policy).Statement) facts.push(`fileSystem policy ${statement(s, ref)}`);
  facts.push(`fileSystem mountTargets=${ofType('data', 'aws_efs_mount_target').map((m) => `${ref(m.values.subnet_id)}/${m.values.security_groups.map(ref).join('+')}`).sort().join(',')}`);
  for (const a of ofType('data', 'aws_efs_access_point')) {
    const v = a.values;
    const ci = v.root_directory[0].creation_info[0];
    facts.push(`${name(a)} fileSystem=${ref(v.file_system_id)} posix=${v.posix_user[0].uid}:${v.posix_user[0].gid} creation=${ci.owner_uid}:${ci.owner_gid}/${ci.permissions}`);
  }
  facts.push(`stored secret values: ${storedSecret.sort().join(',') || 'none'}`);

  // Which module takes values from which: the root module's arguments to each layer.
  facts.push(`inputs network<-${inputs('network').join(',')}`);
  facts.push(`inputs data<-${inputs('data').join(',')}`);
  return facts;
}

/** The Terraform counterpart of cdkFrontendFacts. The admin secret's value is write-only: its form is read
 * from the HCL of terraform/modules/frontend (shortcut: only the one form used there; extend it with the next secret). */
function terraformFrontendFacts({ resources, planned, ref, byName, name }) {
  const facts = [];
  const of = (type) => resources.filter((r) => r.address.startsWith('module.frontend.') && r.type === type && r.mode === 'managed');
  const identity = of('aws_sesv2_email_identity')[0];
  for (const x of of('aws_sesv2_email_identity')) {
    const p = planned[x.address] ?? {};
    const d = p.dkim_signing_attributes?.[0];
    facts.push(`${name(x)} identity=${p.email_identity} dkim=${d?.domain_signing_selector ? 'byodkim' : 'easy'} keyLength=${d?.next_signing_key_length ?? 'default'}`);
    facts.push(`${name(x)} configurationSet=${p.configuration_set_name ?? 'none'} mailFrom=${of('aws_sesv2_email_identity_mail_from_attributes').length ? 'set' : 'none'}`);
  }
  for (const x of of('aws_route53_record').filter((y) => /\.dkim\[\d\]$/.test(y.address))) {
    const i = x.index;
    const token = identity?.values.dkim_signing_attributes?.[0]?.tokens?.[i];
    const ok = x.values.name === `${token}._domainkey.${config.domain}` && json(x.values.records) === json([`${token}.dkim.amazonses.com`]);
    facts.push(`${name(identity)} dkim record ${i + 1} zone=${ref(x.values.zone_id)} ${x.values.type} ttl=${x.values.ttl} value=${ok ? `DkimDNSTokenValue${i + 1}` : `{not token ${i + 1}: ${x.values.name}}`}`);
  }
  for (const x of of('aws_route53_zone')) {
    const p = planned[x.address] ?? {};
    facts.push(`${name(x)} name=${p.name} private=${(x.values.vpc ?? []).map((v) => `${ref(v.vpc_id)}@${v.vpc_region}`).join(',') || 'no'} "${p.comment}"`);
  }
  for (const x of of('aws_iam_group')) facts.push(`${name(x)} group`);
  for (const x of of('aws_iam_user')) {
    const groups = of('aws_iam_user_group_membership').filter((m) => m.values.user === x.values.name).flatMap((m) => m.values.groups).map((g) => byName[g] ?? g);
    const managed = of('aws_iam_user_policy_attachment').filter((m) => m.values.user === x.values.name).map((m) => m.values.policy_arn);
    facts.push(`${name(x)} groups=${groups.sort().join(',')} managed=${managed.join(',') || 'none'} console=${of('aws_iam_user_login_profile').length ? 'yes' : 'no'}`);
  }
  const hcl = hclBlocks(path.join(ROOT, 'terraform', 'modules', 'frontend'));
  for (const x of of('aws_secretsmanager_secret')) {
    const version = of('aws_secretsmanager_secret_version').find((v) => v.values.secret_id === x.values.id);
    let value = 'none';
    if (version) {
      const wo = hcl[`aws_secretsmanager_secret_version.${version.name}`]?.secret_string_wo ?? '';
      const m = wo.match(/^jsonencode\(\{ email = var\.config\.adminEmail, password = ephemeral\.random_password\.(\w+)\.result \}\)$/);
      const b = m && hcl[`ephemeral.random_password.${m[1]}`];
      value = !b ? `unparsed(${wo || 'not write-only'})` : generatedSecret({
        length: Number(b.length),
        punctuation: b.special === 'true' ? (b.override_special && JSON.parse(b.override_special) === SM_PUNCTUATION) || 'other' : false,
        space: false,
        eachType: ['min_upper', 'min_lower', 'min_numeric', ...(b.special === 'true' ? ['min_special'] : [])].every((k) => Number(b[k]) >= 1),
        template: { email: config.adminEmail },
        key: 'password',
      });
      if (version.values.secret_string !== null || version.values.secret_string_wo_version === null) value = `stored(${value})`;
    }
    facts.push(`${name(x)} kms=${ref(x.values.kms_key_id)} removal=${x.values.recovery_window_in_days === 0 ? 'delete' : 'retain'} value=${value} "${x.values.description}"`);
  }
  return facts;
}

// ---- compare

const count = (facts) => facts.reduce((m, f) => m.set(f, (m.get(f) ?? 0) + 1), new Map());
/** The facts of `a` that `b` lacks, as many times as they are missing. */
const missing = (a, b) => [...a].filter(([f, n]) => (b.get(f) ?? 0) < n).map(([f, n]) => [f, n - (b.get(f) ?? 0)]);
const differences = [];
const summaries = [];
let exit = 0;
/** The resources of module.scaler_eks[0] in the root plan of the eks variant; undefined until it ran. */
let EKS_SCALER_RESOURCES;
/** All child modules of that root plan's state, to check the values the root wires in (resolvedEks). */
let EKS_ROOT_MODULES;
for (const variant of VARIANTS) {
  CONFIG_NAME = variant.name;
  config = JSON.parse(fs.readFileSync(path.join(ROOT, variant.dir, `${CONFIG_NAME}.json`), 'utf8'));
  TAGS = { project: 'scalable-bigbluebutton', stage: CONFIG_NAME, owner: config.tags.owner };
  const where = `${variant.dir}/${CONFIG_NAME}.json`;
  let c;
  let t;
  try {
    const inProcess = variant.app ? cdkAppInProcess(variant) : cdkInProcess(variant);
    const templates = cdkTemplates(variant, inProcess);
    const out = path.join(ROOT, 'cdk', 'cdk.out');
    const others = variant.app ? inProcess.templates : Object.fromEntries(['Network', 'Data', 'Cluster'].map((l) => [l.toLowerCase(), path.join(out, `Bbb-${CONFIG_NAME}-${l}.template.json`)])
      .filter(([, f]) => variant.cdkOut && fs.existsSync(f)).map(([l, f]) => [l, JSON.parse(fs.readFileSync(f, 'utf8'))]));
    c = count(cdkFacts(templates, inProcess, others, variant.app ? inProcess.assets : variant.cdkOut ? assetHashes(out) : {}));
    // The in-process stack stands in for cdk.out only where it gives the same facts as cdk.out's template.
    if (variant.cdkOut) {
      const own = count(cdkFacts({ registry: inProcess.template }, inProcess));
      const synth = count(cdkFacts({ registry: templates.registry }, inProcess));
      for (const [f] of [...missing(own, synth), ...missing(synth, own)]) differences.push(`${where}: the in-process Registry stack differs from cdk.out: ${f}`);
    }
    const tfState = await terraformState(variant);
    // The planned Scaler layer of platform eks (module.scaler_eks, landing E06c), for the Scaler block at the end.
    // Only config/valid/eks.json: the variant eks-no-turn (landing E09) is platform eks too, with other names.
    if (variant.name === 'eks') {
      EKS_ROOT_MODULES = tfState.state.root_module.child_modules ?? [];
      EKS_SCALER_RESOURCES = EKS_ROOT_MODULES.filter((m) => m.address === 'module.scaler_eks[0]').flatMap((m) => m.resources ?? []);
    }
    t = count(terraformFacts(variant, tfState));
  } catch (e) {
    console.error(`parity-check: ${where}: could not run: ${e.message}`);
    exit = 2;
    continue;
  }
  const known = new Set();
  // A variant of platform eks (eks-no-turn, landing E09) takes the known differences of the variant eks.
  const names = variant.eks ? [variant.name, 'eks'] : [variant.name];
  const applies = KNOWN.filter((k) => (!k.variant || names.includes(k.variant)) && ![k.unless].flat().some((u) => names.includes(u)) && (!k.layer || variant.layers.includes(k.layer)));
  for (const [side, mine, other] of [['cdk', c, t], ['terraform', t, c]]) {
    for (const [fact, n] of missing(mine, other)) {
      const k = applies.find((x) => x.side === side && (x.fact === fact || x.re?.test(fact)));
      if (k) known.add(k);
      else differences.push(`${where}: only in ${side === 'cdk' ? 'CDK' : 'Terraform'}${n > 1 ? ` (${n} times)` : ''}: ${fact}`);
    }
  }
  for (const k of applies) if (!known.has(k)) differences.push(`${where}: stale known difference (${k.side} no longer has it): ${k.fact ?? k.re}`);
  // Landing E15a (E14-verify mutant P1): the guard order of platform eks is a rule of its own, not only a known
  // difference: each generation's guard call waits for its applier call and its slots' host rules (tools/guard-order.mjs).
  // Landing E15b: on ecs too (group, drain hook, services, host rules, role policies; verifier mutant V04).
  for (const p of guardOrderProblems(t.keys())) differences.push(`${where}: ${p}`);
  if (process.argv.includes('--facts')) for (const f of [...t.keys()].sort()) console.log(`fact ${CONFIG_NAME}: ${f}`);
  summaries.push(`${CONFIG_NAME}.json (${variant.layers.join(', ')}): ${c.size} CDK facts, ${t.size} Terraform facts, ${known.size} known`);
}
// ---- platform eks, the slot objects (landing E06)
//
// The objects of each generation's slots, built by slotManifests() of cdk/lib/k8s-slots.ts and by the Terraform module
// terraform/modules/media/k8s-slots from the same configuration and the same values (target groups, secrets, EFS and the
// image of each key of the generation's set), must be the same objects, key order aside (jsonencode sorts keys).
// Configurations: config/valid/eks.json and eks-edges.json, each as it is and with recording off, recording.offHost on,
// collabora on, no TURN hosts, a second generation g2 retiring without recording, and other names (landing E06b: another
// domain, maxHosts 2 and TURN label relay, so that a value both files share cannot be written into one builder). The
// Terraform side runs in one root module of its own (no provider, no AWS call), `terraform console` prints the lists.
// Since landing E06b the variant eks above also compares the planned Media layer, applier call included.
/**
 * Landing F11: the loader refuses recording.offHost with platform eks until an eks recording worker exists. The objects
 * of the flag stay built and compared: the file is parsed without the block, which is set afterwards.
 */
const withoutOffHostRefusal = (parseConfig, name, raw, generations) => {
  const { recording, ...rest } = raw;
  return { ...parseConfig(name, rest, generations), ...(recording ? { recording } : {}) };
};
const SLOT_CHANGES = {
  '': () => {},
  rec: (r) => { r.bbb.recording = false; },
  off: (r) => { r.recording = { offHost: true }; },
  col: (r) => { r.collabora = { enabled: true }; },
  turn: (r) => { r.turn.hosts = 0; },
  ret: (r) => { r.bbb.retiring = [{ generation: 'g2', recording: false }]; },
  names: (r) => { r.domain = 'meet.example.org'; r.bbb.maxHosts = 2; r.bbb.minHosts = Math.min(r.bbb.minHosts, 2); r.turn.label = 'relay'; },
};
const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);
const firstDifference = (a, b, at = '') => {
  if (JSON.stringify(a) === JSON.stringify(b)) return undefined;
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) for (let i = 0; i < a.length; i++) { const d = firstDifference(a[i], b[i], `${at}[${i}]`); if (d) return d; }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDifference(a[k], b[k], `${at}.${k}`); if (d) return d; }
  }
  return `${at || '/'}: CDK ${JSON.stringify(a)?.slice(0, 160)} <> Terraform ${JSON.stringify(b)?.slice(0, 160)}`;
};
async function slotParity() {
  const req = createRequire(path.join(ROOT, 'cdk', 'package.json'));
  const tsx = req('tsx/cjs/api');
  const lib = (f) => tsx.require(path.join(ROOT, 'cdk', 'lib', f), import.meta.url);
  const { parseConfig } = lib('config.ts');
  const { slotManifests } = lib('k8s-slots.ts');
  const { loadImageLock, lockedImage } = lib('upstream-image.ts');
  const images = loadImageLock();
  const lockFile = path.join(ROOT, 'config', 'valid', 'generations.lock.json');
  const sets = JSON.parse(fs.readFileSync(lockFile, 'utf8')).generations;
  const presentation = JSON.parse(fs.readFileSync(path.join(ROOT, 'automation', 'dist', 'environment.json'), 'utf8')).defaultPresentation;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-slots-'));
  const configs = path.join(dir, 'config');
  fs.mkdirSync(configs);
  fs.copyFileSync(lockFile, path.join(configs, 'generations.lock.json'));
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(ROOT));
  const secretArns = Object.fromEntries(['bbb', 'postgres', 'hasura', 'livekit', 'livekitKeys', 'turn', 'defaultPresentation'].map((s) => [s, `arn:aws:secretsmanager:eu-central-1:123456789012:secret:${s}`]));
  const cases = [];
  const hcl = [];
  for (const base of ['eks', 'eks-edges']) {
    for (const [change, apply] of Object.entries(SLOT_CHANGES)) {
      const name = `slots-${base === 'eks' ? 'a' : 'b'}${change ? `-${change}` : ''}`;
      const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'valid', `${base}.json`), 'utf8'));
      apply(raw);
      // Landing F11: modules/config refuses recording.offHost with platform eks, as the CDK loader does; both sides
      // read the file without the block and get it set afterwards.
      const { recording, ...checked } = raw;
      fs.writeFileSync(path.join(configs, `${name}.json`), JSON.stringify(checked, null, 2));
      const cfg = withoutOffHostRefusal(parseConfig, name, raw, Object.keys(sets));
      const entries = [{ generation: cfg.bbb.generation, recording: cfg.bbb.recording }, ...(cfg.bbb.retiring ?? [])];
      const id = name.replace(/[^a-z0-9]/g, '_');
      for (const e of entries) {
        const refs = {
          image: (key) => lockedImage(images, key, sets[e.generation].images).ref,
          targetGroups: (slot) => ({ public: `arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/${slot}-public/0`, internal: `arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/${slot}-internal/0` }),
          secretArns, fileSystemId: 'fs-0123456789abcdef0', accessPoints: { spool: 'fsap-0spool', handoff: 'fsap-0handoff' }, presentation, upstream: () => Buffer.from('# upstream\n'),
        };
        cases.push({ name, generation: e.generation, cdk: canonical(slotManifests(cfg, e, refs)) });
      }
      hcl.push(`module "config_${id}" {
  source           = "${rel}/terraform/modules/config"
  name             = "${name}"
  config_dir       = "\${path.module}/config"
  generations_lock = "\${path.module}/config/generations.lock.json"
  eks_preview      = true
}
module "slots_${id}" {
  for_each       = { for e in concat([{ generation = module.config_${id}.config.bbb.generation, recording = module.config_${id}.config.bbb.recording }], try(module.config_${id}.config.bbb.retiring, [])) : e.generation => e }
  source         = "${rel}/terraform/modules/media/k8s-slots"
  config         = ${recording ? `merge(module.config_${id}.config, { recording = jsondecode(${JSON.stringify(JSON.stringify(recording))}) })` : `module.config_${id}.config`}
  generation     = each.key
  recording      = each.value.recording
  images         = { for k, e in module.config_${id}.images.by_key : split("/", k)[1] => e.ref if startswith(k, "\${module.config_${id}.generations[each.key].images}/") }
  upstream_files = { "scalelite-post-publish" = "# upstream\\n" }
  target_groups  = { for i in range(module.config_${id}.config.bbb.maxHosts) : "\${each.key}-\${i + 1}" => { public = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/\${each.key}-\${i + 1}-public/0", internal = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/\${each.key}-\${i + 1}-internal/0" } }
  secret_arns    = ${JSON.stringify(secretArns).replace(/"(\w+)":/g, '$1 = ').replace(/,/g, ', ')}
  file_system_id = "fs-0123456789abcdef0"
  access_points  = { spool = "fsap-0spool", handoff = "fsap-0handoff" }
}`);
    }
  }
  fs.writeFileSync(path.join(dir, 'main.tf'), `${hcl.join('\n')}\n`);
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1' };
  await run(TERRAFORM, ['init', '-input=false', '-backend=false'], { cwd: dir, env, maxBuffer: 1 << 28 });
  const expr = `jsonencode({ ${cases.map((c) => `"${c.name}/${c.generation}" = module.slots_${c.name.replace(/[^a-z0-9]/g, '_')}["${c.generation}"].manifests`).join(', ')} })`;
  const child = execFile(TERRAFORM, ['console'], { cwd: dir, env, maxBuffer: 1 << 28 }, () => {});
  child.stdin.end(`${expr}\n`);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const line = out.split('\n').filter((l) => l.startsWith('"')).pop();
  if (code !== 0 || !line) throw new Error(`terraform console on the slot objects ended with ${code}: ${out.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 400)}`);
  const tf = JSON.parse(JSON.parse(line));
  const problems = [];
  for (const c of cases) {
    const d = firstDifference(c.cdk, canonical(tf[`${c.name}/${c.generation}`]));
    if (d) problems.push(`slot objects ${c.name} ${c.generation}: ${d}`);
  }
  if (!process.argv.includes('--keep')) fs.rmSync(dir, { recursive: true, force: true });
  return { problems, summary: `slot objects of platform eks: ${cases.length} generations in ${hcl.length} configurations, ${cases.reduce((n, c) => n + c.cdk.length, 0)} objects` };
}
try {
  const slots = await slotParity();
  differences.push(...slots.problems);
  summaries.push(slots.summary);
} catch (e) {
  console.error(`parity-check: slot objects of platform eks: could not run: ${e.message}`);
  exit = 2;
}

// ---- platform eks, the TURN objects (landing E08)
//
// turnManifests() of cdk/lib/turn-service.ts and the Terraform module terraform/modules/media/k8s-turn, from the same
// configuration and the same values, must give the same objects, key order aside (jsonencode sorts keys).
// Configurations: config/valid/eks.json and eks-edges.json, each as it is, with one TURN host, with eight of type
// c6a.large, and with other relay ports and VPC. Both sides get coturn's entry point and arguments from the CDK app:
// the Terraform module takes them as variables from turn.tf, whose locals the ECS task definition takes too, so the
// example variant above compares them with the CDK app's and tests/turn-eks.tftest.hcl pins that the pod takes them.
// The Terraform side runs in one root module of its own (no provider, no AWS call); `terraform console` prints the lists.
// The variant eks above also compares the planned TURN of the Media layer (EksTurnService of cdk/lib/eks-media-stack.ts
// and modules/media/turn-eks.tf), applier call and its manifests included.
const TURN_CHANGES = {
  '': () => {},
  one: (r) => { r.turn.hosts = 1; },
  eight: (r) => { r.turn.hosts = 8; r.turn.instanceType = 'c6a.large'; },
  ports: (r) => { r.turn.relayPorts = { from: 50000, to: 50999 }; r.vpcCidr = '10.40.0.0/16'; },
};
async function turnParity() {
  const req = createRequire(path.join(ROOT, 'cdk', 'package.json'));
  const tsx = req('tsx/cjs/api');
  const lib = (f) => tsx.require(path.join(ROOT, 'cdk', 'lib', f), import.meta.url);
  const { parseConfig } = lib('config.ts');
  const { COTURN_ENTRY_POINT, coturnArguments, turnManifests } = lib('turn-service.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-turn-'));
  const configs = path.join(dir, 'config');
  fs.mkdirSync(configs);
  const lockFile = path.join(ROOT, 'config', 'valid', 'generations.lock.json');
  fs.copyFileSync(lockFile, path.join(configs, 'generations.lock.json'));
  const generations = Object.keys(JSON.parse(fs.readFileSync(lockFile, 'utf8')).generations);
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(ROOT));
  const refs = {
    nodeRole: 'bbb-node-role', publicSubnets: ['subnet-0a', 'subnet-0b'], hostGroup: 'sg-0turnhost', stageKeyArn: 'arn:aws:kms:eu-central-1:123456789012:key/stage',
    region: 'eu-central-1', secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:turn',
    image: '123456789012.dkr.ecr.eu-central-1.amazonaws.com/coturn@sha256:0000000000000000000000000000000000000000000000000000000000000000',
    targetGroups: { tcp: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/tcp/0', udp: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/udp/0' },
  };
  const cases = [];
  const hcl = [];
  for (const base of ['eks', 'eks-edges']) {
    for (const [change, apply] of Object.entries(TURN_CHANGES)) {
      const name = `turn-${base === 'eks' ? 'a' : 'b'}${change ? `-${change}` : ''}`;
      const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'valid', `${base}.json`), 'utf8'));
      apply(raw);
      fs.writeFileSync(path.join(configs, `${name}.json`), JSON.stringify(raw, null, 2));
      const cfg = parseConfig(name, raw, generations);
      const id = name.replace(/[^a-z0-9]/g, '_');
      cases.push({ name, id, cdk: canonical(turnManifests(cfg, refs)) });
      hcl.push(`module "config_${id}" {
  source           = "${rel}/terraform/modules/config"
  name             = "${name}"
  config_dir       = "\${path.module}/config"
  generations_lock = "\${path.module}/config/generations.lock.json"
  eks_preview      = true
}
module "turn_${id}" {
  source      = "${rel}/terraform/modules/media/k8s-turn"
  config      = module.config_${id}.config
  entry_point = ${JSON.stringify(COTURN_ENTRY_POINT).replace(/\$\{/g, '$${').replace(/%\{/g, '%%{')}
  arguments   = ${JSON.stringify(coturnArguments(cfg)).replace(/\$\{/g, '$${').replace(/%\{/g, '%%{')}
  refs = {
    node_role = "${refs.nodeRole}", public_subnet_ids = ${JSON.stringify(refs.publicSubnets)}, host_group = "${refs.hostGroup}", stage_key_arn = "${refs.stageKeyArn}",
    region = "${refs.region}", secret_arn = "${refs.secretArn}", image = "${refs.image}", target_groups = { tcp = "${refs.targetGroups.tcp}", udp = "${refs.targetGroups.udp}" }
  }
}`);
    }
  }
  fs.writeFileSync(path.join(dir, 'main.tf'), `${hcl.join('\n')}\n`);
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1' };
  await run(TERRAFORM, ['init', '-input=false', '-backend=false'], { cwd: dir, env, maxBuffer: 1 << 28 });
  const expr = `jsonencode({ ${cases.map((c) => `"${c.name}" = module.turn_${c.id}.manifests`).join(', ')} })`;
  const child = execFile(TERRAFORM, ['console'], { cwd: dir, env, maxBuffer: 1 << 28 }, () => {});
  child.stdin.end(`${expr}\n`);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const line = out.split('\n').filter((l) => l.startsWith('"')).pop();
  if (code !== 0 || !line) throw new Error(`terraform console on the TURN objects ended with ${code}: ${out.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 400)}`);
  const tf = JSON.parse(JSON.parse(line));
  const problems = [];
  for (const c of cases) {
    const d = firstDifference(c.cdk, canonical(tf[c.name]));
    if (d) problems.push(`TURN objects ${c.name}: ${d}`);
  }
  if (!process.argv.includes('--keep')) fs.rmSync(dir, { recursive: true, force: true });
  return { problems, summary: `TURN objects of platform eks: ${cases.length} configurations, ${cases.reduce((n, c) => n + c.cdk.length, 0)} objects` };
}
try {
  const turn = await turnParity();
  differences.push(...turn.problems);
  summaries.push(turn.summary);
} catch (e) {
  console.error(`parity-check: TURN objects of platform eks: could not run: ${e.message}`);
  exit = 2;
}

// ---- platform eks, the Scaler layer (landing E07)
//
// EksScalerStack of cdk/lib/eks-scaler-stack.ts in the preview of platform eks, and the Terraform module
// terraform/modules/scaler/eks: for config/valid/eks.json the root module's module.scaler_eks as the eks variant above
// planned and applied it under the mock provider (landing E06c); with recording.offHost on, for which config/valid has no
// file, the module alone on output config of modules/config: per function (by handler) its runtime, size, concurrency,
// place in the VPC, environment (names; the values that are no reference) and the retries and maximum event age of its
// event invoke config (E07m-verify mutant N08); per role the actions and conditions of
// each statement in order; the access entry; each alarm; the schedule. References (ARNs, names of other resources) are
// not compared: they are tokens on one side and mock values on the other.
// shortcut: the offHost variant compares the module alone, not a root plan; upgrade when config/valid gets an eks file
// with recording.offHost.
//
// The comparison above reads a reference as 'ref' on both sides. In the root plan the kube functions of the scaler and
// of the generation guard (module.media, landing E06c) must also get the values of the resources they name: the
// cluster's name, endpoint and CA, and the own-hosts prefix list (resolvedEks).
function resolvedEks() {
  const of = (mod, address) => EKS_ROOT_MODULES.find((m) => m.address === mod)?.resources?.find((r) => r.address === `${mod}.${address}`)?.values;
  const cluster = of('module.cluster', 'aws_eks_cluster.this[0]');
  const list = of('module.network', 'aws_ec2_managed_prefix_list.own_hosts');
  if (!cluster || !list) return ['scaler of platform eks: the root plan of config/valid/eks.json has no EKS cluster or own-hosts list'];
  const want = { CLUSTER_NAME: cluster.name, CLUSTER_ENDPOINT: cluster.endpoint, CLUSTER_CA: cluster.certificate_authority?.[0]?.data };
  const problems = [];
  for (const [what, mod, address, expected] of [
    ['kube function of the scaler', 'module.scaler_eks[0]', 'aws_lambda_function.kube', want],
    ['kube function of the generation guard', 'module.media', 'aws_lambda_function.guard_kube[0]', want],
    ['scaler', 'module.scaler_eks[0]', 'aws_lambda_function.scaler', { OWN_HOSTS_LIST_ID: list.id }],
  ]) {
    const vars = of(mod, address)?.environment?.[0]?.variables;
    if (!vars) { problems.push(`scaler of platform eks: the root plan has no ${mod}.${address}`); continue; }
    for (const [k, v] of Object.entries(expected)) if (!v || vars[k] !== v) problems.push(`scaler of platform eks: ${what} ${k} is ${JSON.stringify(vars[k])}, the root plan's resource has ${JSON.stringify(v)}`);
  }
  return problems;
}
async function scalerParity() {
  const req = createRequire(path.join(ROOT, 'cdk', 'package.json'));
  const tsx = req('tsx/cjs/api');
  const lib = (f) => tsx.require(path.join(ROOT, 'cdk', 'lib', f), import.meta.url);
  const { App } = req('aws-cdk-lib');
  const { buildApp } = lib('app.ts');
  const { parseConfig } = lib('config.ts');
  const { loadImageLock } = lib('upstream-image.ts');
  const imageLock = loadImageLock();
  const plain = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : undefined);
  const env = (vars) => Object.fromEntries(Object.entries(vars ?? {}).sort().map(([k, v]) => [k, k === 'SCALER_PARAMS' ? canonical(JSON.parse(v)) : ['PROBE_FUNCTION', 'KUBE_FUNCTION', 'TOPIC_ARN', 'SCALELITE_SECRET_ARN', 'BBB_SECRET_ARN', 'OWN_HOSTS_LIST_ID', 'CLUSTER_ENDPOINT', 'CLUSTER_CA'].includes(k) ? 'ref' : plain(v)]));
  // A resource is compared as '*' or 'ref' (an ARN or a reference to one), so a right widened to every resource on one
  // side shows. shortcut: two different ARNs both read 'ref'; compare the resolved resource when E10 wires the module in.
  const statement = (s) => ({ actions: [s.Action].flat().sort(), condition: canonical(s.Condition ?? null), resources: [s.Resource].flat().map((r) => (r === '*' ? '*' : 'ref')) });
  // Landing E09: each alarm with its description, its dimensions and its metric math; a dimension value is compared
  // where it is written out (cluster, namespace, pod, stage, role), else it is 'ref' (a name of another resource).
  // Landing E09b (E09-verify mutant W02): a load balancer or target group is compared by which one it is (lbOf and
  // tgOf of each side: lb:public, lb:internal, lb:turn, tg:<workload without hyphens>, tg:turn-tcp, tg:turn-udp).
  const LITERAL = new Set(['ClusterName', 'Namespace', 'PodName', 'Stage', 'Role']);
  const BALANCED = new Set(['LoadBalancer', 'TargetGroup']);
  let which = () => 'ref';
  const dims = (pairs) => pairs.map(([k, v]) => [k, LITERAL.has(k) ? plain(v) ?? 'ref' : BALANCED.has(k) ? which(v) : 'ref']).sort(([a], [b]) => (a < b ? -1 : 1));
  // CDK: the Fn::ImportValue of a Frontend or Media export -> the logical id its output reads -> the construct.
  const CDK_BALANCERS = { Alb: 'lb:public', InternalAlb: 'lb:internal', TurnLoadBalancer: 'lb:turn', TurnTcpTargets: 'tg:turn-tcp', TurnUdpTargets: 'tg:turn-udp' };
  const cdkWhich = (assembly) => {
    const exports = new Map(['Bbb-eks-Frontend', 'Bbb-eks-Media'].flatMap((s) => Object.values(assembly.getStackByName(s).template.Outputs ?? {}).filter((o) => o.Export).map((o) => [o.Export.Name, o.Value['Fn::GetAtt']?.[0]])));
    return (v) => {
      // In the dashboard body the value is already named (bodyText below).
      if (typeof v === 'string' && /^(lb|tg):/.test(v)) return v;
      const id = exports.get(v?.['Fn::ImportValue'])?.replace(/[0-9A-F]{8}$/, '');
      return id === undefined ? 'unknown' : CDK_BALANCERS[id] ?? (/^Target([a-z]+)$/.test(id) ? `tg:${id.slice(6)}` : 'unknown');
    };
  };
  // Terraform: the arn_suffix -> the resource of module.frontend or module.media that has it.
  const tfWhich = (resources) => {
    const byAddress = (a) => {
      const m = /aws_lb\.(public|internal|turn)(\[0\])?$/.exec(a) ?? /aws_lb_target_group\.(this|turn)\["([^"]+)"\]$/.exec(a);
      if (!m) return 'unknown';
      return m[0].startsWith('aws_lb.') ? `lb:${m[1]}` : m[1] === 'turn' ? `tg:turn-${m[2]}` : `tg:${m[2].replace(/-/g, '')}`;
    };
    const bySuffix = new Map(resources.filter((r) => r.type === 'aws_lb' || r.type === 'aws_lb_target_group').map((r) => [r.values.arn_suffix, byAddress(r.address)]));
    return (v) => bySuffix.get(v) ?? 'unknown';
  };
  const alarm = (a) => ({ namespace: a.namespace ?? null, metric: a.metric ?? null, statistic: a.statistic ?? null, period: a.period ?? null, threshold: a.threshold, periods: a.periods, datapoints: a.datapoints ?? null, operator: a.operator, missing: a.missing, insufficient: a.insufficient, description: a.description, dimensions: a.dimensions, queries: [...a.queries].sort((x, y) => (x.id < y.id ? -1 : 1)) });
  // A dashboard line [namespace, metric, (name, value)..., options] with its values as dims() reads them.
  const widgets = (body) => body.widgets.map((w) => ({ title: w.properties.title, period: w.properties.period, x: w.x, y: w.y, lines: w.properties.metrics.map((l) => {
    const options = typeof l.at(-1) === 'object' ? l.at(-1) : {};
    const rest = l.slice(2, typeof l.at(-1) === 'object' ? -1 : undefined);
    return { namespace: l[0], metric: l[1], dimensions: dims(Array.from({ length: rest.length / 2 }, (_, i) => [rest[2 * i], rest[2 * i + 1]])), options: canonical(options) };
  }) }));
  // eks-no-turn: turn.hosts 0 (E08m-verify mutant T22): no TURN alarm, no TURN widget.
  const VARIANTS = { eks: () => {}, 'eks-offhost': (r) => { r.recording = { offHost: true }; }, 'eks-no-turn': (r) => { r.turn.hosts = 0; } };
  const cdk = {};
  for (const [name, change] of Object.entries(VARIANTS)) {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'valid', 'eks.json'), 'utf8'));
    change(raw);
    const config = withoutOffHostRefusal(parseConfig, 'eks', raw, Object.keys(imageLock.generations));
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-scaler-'));
    try {
      const app = new App({ context: { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'cdk', 'cdk.json'), 'utf8')).context, eksPreview: 'true' }, analyticsReporting: true, outdir });
      buildApp(app, config, { imageLock });
      const { log, error, warn } = console;
      let t;
      try {
        console.log = console.error = console.warn = () => {};
        const assembly = app.synth();
        t = assembly.getStackByName('Bbb-eks-Scaler').template;
        which = cdkWhich(assembly);
      } finally {
        Object.assign(console, { log, error, warn });
      }
      const res = Object.entries(t.Resources);
      const of = (type) => res.filter(([, r]) => r.Type === type);
      const functions = Object.fromEntries(of('AWS::Lambda::Function').map(([id, r]) => {
        const p = r.Properties;
        const roleId = p.Role['Fn::GetAtt'][0];
        const policy = of('AWS::IAM::Policy').find(([, x]) => x.Properties.Roles.some((ro) => ro.Ref === roleId))[1];
        const invokeConfig = of('AWS::Lambda::EventInvokeConfig').find(([, x]) => x.Properties.FunctionName.Ref === id)?.[1];
        return [p.Handler, { runtime: p.Runtime, arch: p.Architectures, timeout: p.Timeout, memory: p.MemorySize, concurrency: p.ReservedConcurrentExecutions, vpc: p.VpcConfig !== undefined, env: env(p.Environment?.Variables), statements: policy.Properties.PolicyDocument.Statement.map(statement), retries: invokeConfig?.Properties.MaximumRetryAttempts ?? null, maxEventAge: invokeConfig?.Properties.MaximumEventAgeInSeconds ?? null }];
      }));
      const alarms = Object.fromEntries(of('AWS::CloudWatch::Alarm').map(([, r]) => {
        const p = r.Properties;
        const pairs = (d) => (d ?? []).map((x) => [x.Name, x.Value]);
        const queries = (p.Metrics ?? []).map((m) => ({ id: m.Id, expression: m.Expression ?? null, returnData: m.ReturnData !== false, metric: m.MetricStat ? { namespace: m.MetricStat.Metric.Namespace, metric: m.MetricStat.Metric.MetricName, statistic: m.MetricStat.Stat, period: m.MetricStat.Period, dimensions: dims(pairs(m.MetricStat.Metric.Dimensions)) } : null }));
        return [p.AlarmName.replace(/^bbb-eks-(scaler-)?/, ''), alarm({ namespace: p.Namespace, metric: p.MetricName, statistic: p.Statistic, period: p.Period, threshold: p.Threshold, periods: p.EvaluationPeriods, datapoints: p.DatapointsToAlarm, operator: p.ComparisonOperator, missing: p.TreatMissingData, insufficient: (p.InsufficientDataActions ?? []).length > 0, description: p.AlarmDescription, dimensions: dims(pairs(p.Dimensions)), queries })];
      }));
      // The dashboard body is one Fn::Join; each reference in it is a value inside a JSON string.
      const [, board] = of('AWS::CloudWatch::Dashboard')[0];
      // A load balancer or target group goes in as which() names it (landing E09b), any other reference as REF.
      const bodyText = typeof board.Properties.DashboardBody === 'string' ? board.Properties.DashboardBody : board.Properties.DashboardBody['Fn::Join'][1].map((x) => (typeof x === 'string' ? x : /^(lb|tg):/.test(which(x)) ? which(x) : 'REF')).join('');
      const dashboard = { name: board.Properties.DashboardName, widgets: widgets(JSON.parse(bodyText)) };
      const [, entry] = of('AWS::EKS::AccessEntry')[0];
      const [, schedule] = of('AWS::Scheduler::Schedule')[0];
      cdk[name] = canonical({ functions, alarms, dashboard, access: { type: entry.Properties.Type, groups: entry.Properties.KubernetesGroups }, schedule: { expression: schedule.Properties.ScheduleExpression, timezone: schedule.Properties.ScheduleExpressionTimezone, state: schedule.Properties.State ?? 'ENABLED', retry: schedule.Properties.Target.RetryPolicy.MaximumRetryAttempts } });
    } finally {
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-scaler-tf-'));
  const configs = path.join(dir, 'config');
  fs.mkdirSync(configs);
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.cpSync(path.join(ROOT, 'terraform', 'tests', 'mocks'), path.join(dir, 'tests', 'mocks'), { recursive: true });
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(ROOT));
  const hcl = [];
  // The eks variant comes from the root plan; only the others need the module on its own.
  const alone = Object.keys(VARIANTS).filter((name) => name !== 'eks');
  for (const [name, change] of Object.entries(VARIANTS).filter(([k]) => alone.includes(k))) {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'valid', 'eks.json'), 'utf8'));
    change(raw);
    fs.mkdirSync(path.join(configs, name));
    fs.writeFileSync(path.join(configs, name, 'eks.json'), JSON.stringify(raw, null, 2));
    const id = name.replace(/[^a-z0-9]/g, '_');
    hcl.push(`module "scaler_${id}" {
  source  = "${rel}/terraform/modules/scaler/eks"
  config  = merge(jsondecode(file("\${path.module}/config/${name}/eks.json")), { stage = "eks" })
  network = { isolated_subnet_ids = ["subnet-1", "subnet-2"], security_group_ids = { probe = "sg-1", eksApplier = "sg-2" }, own_hosts_prefix_list = { id = "pl-0123456789abcdef0", arn = "arn:aws:ec2:eu-central-1:123456789012:prefix-list/pl-0123456789abcdef0" } }
  data    = { key_arn = "arn:aws:kms:eu-central-1:123456789012:key/mock-stage-key", secret_arns = { scaleliteApiSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:s", bbbSharedSecret = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:b" }, database = { cluster_identifier = "mock-aurora" }, cache = { id = "mock-valkey" } }
  cluster = { name = "bbb-eks", endpoint = "https://0123456789ABCDEF.gr7.eu-central-1.eks.amazonaws.com", certificate_authority = "Q0E=" }
  frontend = { load_balancers = { public = "app/mock/1", internal = "app/mock-internal/2" }, target_groups = { greenlight = "targetgroup/gl/3", "scalelite-nginx" = "targetgroup/sn/4", "scalelite-nginx-internal" = "targetgroup/sni/5" } }
  media    = { turn = ${raw.turn.hosts > 0 ? '{ load_balancer = "net/mock-turn/6", target_groups = { tcp = "targetgroup/tcp/7", udp = "targetgroup/udp/8" }, group = null }' : 'null'} }
}`);
  }
  fs.writeFileSync(path.join(dir, 'main.tf'), `provider "aws" {
  region                      = "eu-central-1"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}
${hcl.join('\n')}\n`);
  // The ARNs a resource checks for their form (alarm actions, invoked functions, the access entry's principal).
  const overrides = alone.flatMap((name) => {
    const m = `module.scaler_${name.replace(/[^a-z0-9]/g, '_')}`;
    return [['aws_sns_topic.this', 'arn:aws:sns:eu-central-1:123456789012:bbb-eks-scaler'], ...['scaler', 'probe', 'kube'].map((f) => [`aws_lambda_function.${f}`, `arn:aws:lambda:eu-central-1:123456789012:function:mock-${f}`]), ['aws_iam_role.function["kube"]', 'arn:aws:iam::123456789012:role/mock-kube']]
      .map(([t, arn]) => `override_resource {\n  target = ${m}.${t}\n  values = { arn = "${arn}" }\n}\n`);
  });
  fs.writeFileSync(path.join(dir, 'tests', 'p.tftest.hcl'), `mock_provider "aws" {\n  source = "./tests/mocks"\n}\n${overrides.join('')}run "p" {\n  command = apply\n}\n`);
  const tfEnv = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', AWS_ENDPOINT_URL: 'http://127.0.0.1:9' };
  const cache = path.join(ROOT, 'terraform', '.terraform', 'providers');
  if (fs.existsSync(cache) && !tfEnv.TF_PLUGIN_CACHE_DIR) tfEnv.TF_PLUGIN_CACHE_DIR = cache;
  const problems = [];
  try {
    await run(TERRAFORM, ['init', '-input=false', '-backend=false'], { cwd: dir, env: tfEnv, maxBuffer: 1 << 28 });
    let stdout;
    try {
      ({ stdout } = await run(TERRAFORM, ['test', '-json', '-verbose', '-no-color'], { cwd: dir, env: tfEnv, maxBuffer: 1 << 30 }));
    } catch (e) {
      throw new Error(`terraform test of modules/scaler/eks failed: ${(e.stdout ?? '').split('\n').filter((l) => l.includes('"diagnostic"')).map((l) => JSON.parse(l)['@message']).join('; ') || e.message}`);
    }
    const state = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.type === 'test_state')?.test_state;
    if (!state) throw new Error('terraform test printed no state');
    const all = (state.root_module?.child_modules ?? []).flatMap((m) => [...(m.resources ?? []), ...(m.child_modules ?? []).flatMap((c) => c.resources ?? [])]);
    if (!EKS_SCALER_RESOURCES?.length) throw new Error('the root plan of config/valid/eks.json has no module.scaler_eks[0]');
    // The values the module alone is given above, by which load balancer or target group they stand for.
    const GIVEN = { 'app/mock/1': 'lb:public', 'app/mock-internal/2': 'lb:internal', 'targetgroup/gl/3': 'tg:greenlight', 'targetgroup/sn/4': 'tg:scalelitenginx', 'targetgroup/sni/5': 'tg:scalelitenginxinternal', 'net/mock-turn/6': 'lb:turn', 'targetgroup/tcp/7': 'tg:turn-tcp', 'targetgroup/udp/8': 'tg:turn-udp' };
    for (const name of Object.keys(VARIANTS)) {
      const mine = name === 'eks' ? EKS_SCALER_RESOURCES : all.filter((r) => r.address.startsWith(`module.scaler_${name.replace(/[^a-z0-9]/g, '_')}.`));
      which = name === 'eks' ? tfWhich(EKS_ROOT_MODULES.filter((m) => ['module.frontend', 'module.media'].includes(m.address)).flatMap((m) => m.resources ?? [])) : (v) => GIVEN[v] ?? 'unknown';
      const ofType = (type) => mine.filter((r) => r.type === type);
      const policies = ofType('aws_iam_role_policy');
      const functions = Object.fromEntries(ofType('aws_lambda_function').map((r) => {
        const v = r.values;
        const key = { 'index.scalerEks': 'scaler', 'index.probe': 'probe', 'index.kube': 'kube' }[v.handler];
        const invokeConfig = ofType('aws_lambda_function_event_invoke_config').find((c) => c.values.function_name === v.function_name)?.values;
        return [v.handler, { runtime: v.runtime, arch: v.architectures, timeout: v.timeout, memory: v.memory_size, concurrency: v.reserved_concurrent_executions, vpc: (v.vpc_config ?? []).length > 0, env: env(v.environment?.[0]?.variables), statements: JSON.parse(policies.find((p) => p.address.endsWith(`aws_iam_role_policy.${key}`)).values.policy).Statement.map(statement), retries: invokeConfig?.maximum_retry_attempts ?? null, maxEventAge: invokeConfig?.maximum_event_age_in_seconds ?? null }];
      }));
      const alarms = Object.fromEntries(ofType('aws_cloudwatch_metric_alarm').map((r) => {
        const v = r.values;
        const queries = (v.metric_query ?? []).map((q) => {
          const m = q.metric?.[0];
          return { id: q.id, expression: q.expression || null, returnData: q.return_data !== false, metric: m ? { namespace: m.namespace, metric: m.metric_name, statistic: m.stat, period: m.period, dimensions: dims(Object.entries(m.dimensions ?? {})) } : null };
        });
        return [v.alarm_name.replace(/^bbb-eks-(scaler-)?/, ''), alarm({ namespace: v.namespace || null, metric: v.metric_name || null, statistic: v.statistic || null, period: v.period || null, threshold: v.threshold, periods: v.evaluation_periods, datapoints: v.datapoints_to_alarm, operator: v.comparison_operator, missing: v.treat_missing_data, insufficient: (v.insufficient_data_actions ?? []).length > 0, description: v.alarm_description, dimensions: dims(Object.entries(v.dimensions ?? {})), queries })];
      }));
      const board = ofType('aws_cloudwatch_dashboard')[0].values;
      const dashboard = { name: board.dashboard_name, widgets: widgets(JSON.parse(board.dashboard_body)) };
      const entry = ofType('aws_eks_access_entry')[0].values;
      const schedule = ofType('aws_scheduler_schedule')[0].values;
      const tf = canonical({ functions, alarms, dashboard, access: { type: entry.type, groups: [...entry.kubernetes_groups].sort() }, schedule: { expression: schedule.schedule_expression, timezone: schedule.schedule_expression_timezone, state: schedule.state, retry: schedule.target[0].retry_policy[0].maximum_retry_attempts } });
      const d = firstDifference(cdk[name], tf);
      if (d) problems.push(`scaler of platform eks ${name}: ${d}`);
      // A load balancer or target group neither side could name would compare equal as 'unknown'.
      for (const [side, v] of [['CDK', cdk[name]], ['Terraform', tf]]) if (JSON.stringify(v).includes('"unknown"')) problems.push(`scaler of platform eks ${name}: ${side} names a load balancer or target group that tools/parity-check.mjs cannot tell (which())`);
    }
    problems.push(...resolvedEks());
  } finally {
    if (!process.argv.includes('--keep')) fs.rmSync(dir, { recursive: true, force: true });
  }
  const n = Object.values(cdk).reduce((s, c) => s + Object.keys(c.functions).length + Object.keys(c.alarms).length + 2, 0);
  return { problems, summary: `scaler of platform eks: ${Object.keys(VARIANTS).length} configurations (eks from the root plan), ${n} objects (functions, alarms, access entry, schedule)` };
}
try {
  const scaler = await scalerParity();
  differences.push(...scaler.problems);
  summaries.push(scaler.summary);
} catch (e) {
  console.error(`parity-check: scaler of platform eks: could not run: ${e.message}`);
  exit = 2;
}

for (const d of differences.sort()) console.log(d);
console.error(`parity-check: ${summaries.join('; ')}; ${differences.length} difference(s); no AWS call in the plan`);
process.exitCode = exit || (differences.length ? 1 : 0);
