# Platform eks (preview)

The default platform, `ecs`, is what the rest of the documentation describes. This file covers `platform: "eks"` in
`config/<stage>.json`, which runs the containers on Amazon EKS Auto Mode instead. Every eks-specific fact lives here.

## Status and how to build the preview

Synth, plan and deploy refuse `platform: "eks"` with `config/<stage>.json: platform eks is not built yet: ...`. The
full text is `EKS_NOT_BUILT` in `cdk/lib/config.ts`, and `terraform/modules/config/main.tf` has the same words.
The guard exists because the preview lacks office conversion, the recording worker and the recording retention run.
Such a stage could pass for a finished conference system.

A preview switch builds the seven layers Network, Data, Registry, Cluster, Frontend, Media and Scaler, with their
alarms and dashboard, and nothing else:

```
npx cdk synth -c config=<stage> -c eksPreview=true
terraform -chdir=terraform plan -var config=<stage> -var eks_preview=true -out=$HOME/plans/<stage>.tfplan
```

The CDK context takes `true` or `"true"` (`eksPreview()` in `cdk/lib/app.ts`). With platform ecs the switch has no
effect.

What the preview does not do:

- No office conversion and no recording worker. `recording.offHost` true is refused (see
  [Recordings on eks](#recordings-on-eks)).
- No recording retention run, so the alarms `scaler-retention-errors` and `scaler-retention-missing` do not exist.
- No warm pool: `bbb.warmPool` must be 0, because Auto Mode keeps no stopped hosts.

The preview has run on test stages, built with the CDK app and with Terraform. The numbers below that say "measured"
come from those stages. What they did not show is listed in [Limits and what is not shown](#limits-and-what-is-not-shown).
Prices are in [costs.md](costs.md).

## Configuration rules

The `eks` block is set exactly when `platform` is `eks` (`config/schema.json`, `cdk/lib/config.ts`). The Terraform
form checks the same rules in `terraform/modules/config`.

| Field or rule | Value |
| --- | --- |
| `eks.kubernetesVersion` | `1.36` or `1.37`. Every add-on in `eks.lock.json` must be pinned for it, or synth stops. |
| `eks.frontendInstanceTypes` | 1 to 5 x86_64 types for the Greenlight and Scalelite nodes. No Graviton type. |
| `eks.nodeMaxAgeHours` | 24 to 480. Auto Mode starts to replace a node at this age. |
| `eks.forcedDrainHours` | 1 to 96. How long a pod on a node being replaced keeps running. |
| `eks.adminRoleArn` | Optional. The IAM role that gets cluster administrator access. Absent: no person has access. |
| Node lifetime | `eks.nodeMaxAgeHours` plus twice `eks.forcedDrainHours` is at most 504 (21 days, the longest Auto Mode lets a node run). 432 and 72 is refused with `got 576`. |
| Lower bound of the node age | `eks.nodeMaxAgeHours` is at least `maintenance.hostMaxAgeHours` plus the longest time without a maintenance window plus `scaler.drainNotifyHours`. |
| `maintenance` | Required, so that the scaler replaces each node in a window before Auto Mode does. |
| `bbb.warmPool` | Must be 0. |
| `recording.offHost` | Must be false. |
| Node sizes | No type of size nano, micro or small, and no size medium outside the t family. Those have 1 vCPU, and Auto Mode launches only types with more than 1 CPU. For TURN, `t3a.medium` is the smallest. |

The stage files in `config/valid/eks*.json` use 360 and 72 hours. A node runs up to `eks.nodeMaxAgeHours` plus twice
`eks.forcedDrainHours`, so an AMI update reaches it that much later. A new value reaches the NodePools at the next
deploy. A node that already runs keeps the values of its NodeClaim.

## What each layer builds

### Network

- The security group of the EKS control plane. It admits HTTPS (443) only from the node groups of the BigBlueButton
  hosts, of Greenlight and Scalelite, and of TURN, and from the applier's group. No address range reaches it.
- The control plane reaches the nodes' kubelets (10250). On the Greenlight and Scalelite nodes it also reaches the
  admission webhooks of the CloudWatch operator (9443). That operator tolerates no taint, so it runs only there.
- The applier's group (also used by the scaler's and the guard's kube functions) reaches the control plane and HTTPS
  out. From the isolated subnets the only way out is the S3 gateway endpoint, which carries the answer to
  CloudFormation. Nothing reaches the group.
- With TURN hosts: the Secrets Manager interface endpoint (see [Secrets Manager endpoint](#secrets-manager-endpoint)).

### Data

- The EKS cluster role with `AmazonEKSClusterPolicy`, `AmazonEKSComputePolicy`, `AmazonEKSBlockStoragePolicy`,
  `AmazonEKSLoadBalancingPolicy` and `AmazonEKSNetworkingPolicy`.
- Two statements in the stage key's policy for that role, those of the EKS User Guide for Auto Mode: use of the key,
  and grants only for AWS resources.
- The key policy has no statement for the ECS service-linked role, because there is no ECS cluster. An account that
  never used ECS needs no `AWSServiceRoleForECS` for this platform.

### Registry

As with platform ecs. The slot pods pull their images by digest from it.

### Cluster

`cdk/lib/eks-cluster-stack.ts` builds:

- The EKS cluster `bbb-<stage>` with Auto Mode. Compute, block storage and load balancing are on, and no built-in node
  pool exists. The Kubernetes version is `eks.kubernetesVersion`. At the end of standard support EKS upgrades the
  cluster instead of charging extended support.
- A private Kubernetes API endpoint only. It is reached from inside the VPC.
- Encryption of the Kubernetes API data with the stage key.
- All five control plane logs in `/aws/eks/bbb-<stage>/cluster`, kept `logRetentionDays` days.
- Access entries for the node role, the applier role and, when set, `eks.adminRoleArn`. The applier and the
  administrator get `AmazonEKSClusterAdminPolicy` on the whole cluster. Nobody else has access, not even whoever
  deploys. The scaler's and the guard's kube functions get their own entries in their layers.
- The CA data in the SSM parameter `/bbb/<stage>/eks/certificate-authority`, which the other layers read.
- The applier function and its custom resource `Custom::K8sApply` (see [The applier](#the-applier)).

The applier of this layer applies the objects of `assets/k8s/`:

- The ConfigMap `kube-system/amazon-vpc-cni` with `enable-network-policy-controller: "true"`, applied first. It turns
  on the Network Policy Controller of Auto Mode. Without it no NetworkPolicy takes effect.
- Namespaces `bbb-media` and `bbb-turn` with Pod Security `privileged`, and `bbb-frontend` with `restricted`.
- NodeClasses `bbb-media` (the BigBlueButton hosts' group, 130 GiB root volume) and `bbb-frontend` (the tasks' group,
  50 GiB). Both use the public subnets, a public IPv4 per node and the stage key on the root volume. They carry no
  tags, because the managed cluster policies refuse custom NodeClass tags.
- One NodePool `bbb-<generation>` per generation: `bbb.instanceType`, on-demand, tainted with the generation, at most
  `bbb.maxHosts` + 1 nodes. Empty nodes go after 60 s. Disruption for drift and underuse is blocked. Nodes expire after
  `eks.nodeMaxAgeHours`, with a `terminationGracePeriod` of twice `eks.forcedDrainHours` (see [Node expiry](#node-expiry)).
- NodePool `frontend`: `eks.frontendInstanceTypes`, on-demand, no node limit, one node disrupted at a time.
- The RBAC of the scaler and the generation guard (`assets/k8s/rbac.json`, groups `bbb-scaler` and
  `bbb-generation-guard`).
- The admission policy `bbb-host-network` (see below).
- In `bbb-frontend` a NetworkPolicy that denies all traffic and one that allows DNS (port 53, UDP and TCP).

The Greenlight and Scalelite nodes have a public IPv4, as the Fargate tasks of platform ecs do. The VPC has no NAT
gateway, and these nodes reach SMTP and the AWS APIs over that address. Only what the security group
`TaskSecurityGroup` allows reaches them. The stack adds no NAT gateway and no Elastic IP.

No NodeClass sets `networkPolicy`, so it stays `DefaultAllow`. A pod that no NetworkPolicy selects is not restricted.
`DefaultDeny` would also cut the add-ons' pods on that node off the Kubernetes API.

**Admission policy `bbb-host-network`.** It allows host network and the capability `NET_ADMIN` or `ALL` (in any letter
case) only in `bbb-media` and `bbb-turn`. Its binding also leaves out `kube-system` and `amazon-cloudwatch`. It checks
nothing else, such as `privileged`, `SYS_ADMIN` or `BPF`. That a pod in `bbb-frontend` cannot get around its
NetworkPolicies also rests on Pod Security `restricted` and on the applier's content guard.

**Add-ons.** The Cluster layer installs no EKS add-on. They come with the layers that use them: the Frontend layer
installs all three. `eks.lock.json` holds their versions.

### Frontend

The load balancers, names, certificates, mail, WAF, the db-users and smtp-password helpers and the four target groups
are those of platform ecs. In place of the Fargate services and the setup task, `cdk/lib/frontend-eks.ts` and
`cdk/lib/frontend-k8s.ts` build these objects from the templates `assets/k8s/frontend-*.json`:

- Deployments `scalelite-api`, `scalelite-nginx`, `scalelite-poller`, `scalelite-recording-importer` and `greenlight`
  in `bbb-frontend` on NodePool `frontend`, one pod each. The poller and the importer roll out with `Recreate`.
- Each Deployment comes from the same task specification as on ECS: image, environment, secrets, command, CPU and
  memory (requests equal limits), port and EFS mounts. The ECS health check becomes the startup and liveness probe.
  The one-off containers become init containers.
- Pod Security `restricted`: a non-root user per workload, no privilege escalation, every capability dropped, no
  service account token, and `enableServiceLinks: false`. Service links would set variables such as
  `SCALELITE_API_PORT`, which the nginx image's start reads.
- Users (`FRONTEND_RUN` in `cdk/lib/frontend-k8s.ts`, read from each pinned image):
  - Scalelite's API, poller and importer run as the image's user `scalelite` (1000:1000).
  - `scalelite-nginx` runs as the image's user `nginx` (100:101). The pod sysctl `net.ipv4.ip_unprivileged_port_start`
    `80` lets it bind port 80. An init container fills an emptyDir on `/etc/nginx/http.d` with the image's templates.
  - Greenlight and `greenlight-setup` run as 1000:1000 with emptyDirs on `tmp`, `log`, `app/assets/builds` and
    `public/assets` under `/usr/src/app`.
- A new image digest fails `cdk/test/frontend-images.test.ts` and `terraform test` until its facts in
  `cdk/test/fixtures/frontend-images.json` are read again.
- Services and four TargetGroupBindings (`targetType: ip`, no `networking` field) onto the stack's target groups, which
  carry the tag `eks:eks-cluster-name`. Auto Mode makes no load balancer.
- Per workload with secrets, a SecretProviderClass with the secrets' ARNs and JSON fields only. The Secrets Store CSI
  driver reads them with the workload's Pod Identity and mirrors them into a Kubernetes Secret of the workload's name.
  Each role reads exactly the secrets its ECS execution role reads. No template holds a secret value.
- Four static PersistentVolumes on the access points of the Data layer (EFS CSI driver, mount options `tls` and
  `iam`), each with its claim.
- NetworkPolicies of `bbb-frontend`: from the VPC to Greenlight (3000) and nginx (80), and from nginx to the API (3000).
  Out: HTTPS (443), PostgreSQL and Valkey inside the VPC, and SMTP (587) for Greenlight.
- The Job `greenlight-setup` with the setup command of the ECS task.
- The add-ons `aws-efs-csi-driver`, whose node plugin `efs-csi-node-sa` mounts the four access points with its own Pod
  Identity, and `aws-secrets-store-csi-driver-provider` with the secret mirror on.
- The add-on `amazon-cloudwatch-observability` and the container log groups (see [Container logs](#container-logs)).

No NetworkPolicy goes into the add-ons' namespaces (`kube-system`, `amazon-cloudwatch`, `aws-secrets-manager`). There
it would restrict the add-on pods it selects.

The applier applies these objects in three calls. First everything but Greenlight. Then the Job, whose previous run it
deletes first and which it waits for. A failure of the Job fails the deploy. Then Greenlight's Deployment and bindings. So no
Greenlight pod serves before registration is set and the administrator exists.

### Media

`cdk/lib/eks-media-stack.ts` builds, per slot `gN-k`:

- Two target groups (type `ip`, HTTPS 8443, health `/bigbluebutton/api`, tag `eks:eks-cluster-name`).
- The host rule `gN-k.bbb.<domain>` on both Frontend HTTPS listeners, with the ids and priorities of the ECS slots. So
  Media deploys after Frontend.

Per generation it builds a role for Pod Identity, associated with the service account `bbb-<g>-slot` in `bbb-media`.
The role reads exactly the seven secrets the ECS execution roles of its slots read. It uses the stage key only through
Secrets Manager and only for them. The stage's copy of the default presentation comes from the same helper as on ECS.

Per generation one applier call applies the slot objects of `cdk/lib/k8s-slots.ts`, after the role and the
presentation:

- The service account `bbb-<g>-slot`.
- The ConfigMap `bbb-<g>-host-files`: the host files of `assets/bbb-host`, the same bytes the ECS user data writes.
- The SecretProviderClass `bbb-<g>-secrets`: the ARNs of the seven secrets, no value.
- While the generation records, the EFS volume and claim of the recording spool.
- Per slot a Deployment `slot-gN-k` with 0 replicas (only the scaler sets 1), a Service, a PodDisruptionBudget with
  `maxUnavailable: 0` and two TargetGroupBindings.

The slot pod runs the containers of the two ECS tasks of the slot from the same code (`BbbSlotGeneration.containers()`).
They share images by digest, entry points, arguments, environment, secrets, memory and mounts.

- It runs in the host network of a node of NodePool `bbb-<g>`, in zone a for odd and zone b for even slot numbers.
- One slot pod runs per node. The pod carries `karpenter.sh/do-not-disrupt`.
- Each main container sleeps `eks.forcedDrainHours` in `preStop`, and the pod's grace is as long.

Differences to ECS:

- No `wait-for-base` container: redis and postgres are native sidecars with a startup probe.
- `default-presentation` ends with 0 when it fails.
- livekit has no `SYS_NICE` and `SYS_RESOURCE`, because the applier's content guard allows neither.
- Data directories and tmpfs are `emptyDir`.
- No awslogs: the container logs go to `/aws/containerinsights/bbb-<stage>/application`.
- The recordings container has a liveness probe (see [Recordings container start](#recordings-container-start)).

A slot pod was `Ready` 2 min 25 s to 2 min 46 s after its replicas went to 1, a new node included. This was measured
on one slot started by hand on each of two test stages.

**Replicas stay the scaler's.** A generation whose configuration does not change keeps its properties, so
CloudFormation does not call the applier again. A change of `bbb.maxHosts` does call it again. For an existing slot
Deployment the applier sends `replicas` only with the value the cluster holds, so the scaler's value stays. A new
slot starts at 0.

A slot that left the list keeps its Deployment and bindings in the cluster. The scaler never starts it. Its deleted
target groups count as unhealthy, with a log line.

`generations.lock.json` holds per generation `eksSha256`, the hash of these objects, beside the ECS `sha256`
(`cdk/test/generation-freeze.test.ts`). The Terraform form builds the same objects in
`terraform/modules/media/k8s-slots`, and `tools/parity-check.mjs` compares the two builders.

### Scaler

`cdk/lib/eks-scaler-stack.ts` builds the scaler (`index.scalerEks`, outside the VPC, every minute from EventBridge
Scheduler), its probe, and a kube function (`index.kube`, `KUBE_CALLS=scaler`). The kube function runs in the isolated
subnets with the applier's group.

The scaler runs the same `decide()` as on ECS. `automation/src/observe-eks.ts` and `automation/src/act-eks.ts` read and
change the slot Deployments through the kube function:

- `replicas` 0 or 1 is the desired capacity.
- The scaler's marks are annotations `bbb-scaler/<key>` of the Deployments. The cluster-wide marks sit on the first
  slot's Deployment.
- A pod is the slot's host. Its node's `creationTimestamp` is the host's age.
- When nobody can be on the pod, the scaler deletes it once with a grace of 30 s before it sets replicas to 0.
  Otherwise the Deployment deletes it with its full grace, and its `preStop` keeps it running. A second DELETE does not
  shorten that grace.
- From `eks.nodeMaxAgeHours` minus `scaler.drainNotifyHours` on, the scaler replaces a node outside a maintenance
  window too.
- It fills the prefix list `bbb-<stage>-own-hosts` from the ExternalIP of each node that runs a slot pod and of each
  node of NodePool `turn`. Auto Mode nodes carry no EC2 tag of the stage, which the ECS scaler reads. A node without an
  ExternalIP adds no entry. A new node enters the list at the next minute run, not at its start.

The kube function's role has no AWS right but its logs and network interfaces. Its access entry gives it the
Kubernetes group `bbb-scaler` and no access policy. The Role `bbb-scaler` and the ClusterRole `bbb-scaler-nodes`
let it scale and annotate the Deployments of `bbb-media`, read and delete its pods, read its TargetGroupBindings, and
read the nodes.

The alarms are in [Alarms and dashboard](#alarms-and-dashboard). The scaler's general rules are in
[operations.md](operations.md#scaler).

## The applier

The applier function (`index.k8sApply`, `automation/src/k8s-apply.ts`) runs in the isolated subnets, because the
Kubernetes API is private. It applies a list of Kubernetes objects with server-side apply, field manager
`bbb-applier`, and force. A field someone changed by hand goes back to the configuration's value. The exception is
`replicas` of an existing slot Deployment, which stays the scaler's.

- The templates are filled at synth time from the configuration and the stack's own values, and from nothing else
  (`cdk/lib/k8s-manifests.ts`). The Terraform form fills the same files.
- It has no resource policy. Only CloudFormation calls it, with the rights of whoever deploys.
- In the cluster it is administrator. EKS has no narrower access policy that may create ClusterRoles, NodeClasses,
  NodePools and admission policies. The content guard narrows what it applies.
- Each call names its own target groups (property `TargetGroups`). A TargetGroupBinding to any other target group is
  refused, also one of another stack in the same account and region.
- A network error, a timeout, or a 401 or 403 repeats the whole call, with waits from 5 s doubling up to 60 s, for at
  most 10 minutes. Right after the cluster turns active, the endpoint or the access entry may not be ready yet.
- After the apply it waits until each Deployment in `bbb-frontend` is available: at most 10 minutes per Deployment and
  never past the call's deadline. `ProgressDeadlineExceeded` fails the call at once.
- An object that leaves a list stays in the cluster and is named in the applier's log
  `/bbb/<stage>/k8s-apply-helper`.

**Delete.** The calls of the Cluster and Frontend layers have `OnDelete` `keep` and make no call on delete. Their
objects go with the cluster. The call of one generation and the TURN call have `OnDelete` `delete`:

- A generation's call removes its objects when the generation leaves the configuration, after the generation guard let
  it go.
- `turn.hosts` 0 removes coturn, its two TargetGroupBindings, the NodePool `turn` and the NodeClass `bbb-turn`. The
  Namespace `bbb-turn` stays, because it belongs to the Cluster layer.
- The order is the TargetGroupBindings first, then the Deployments, then what they use. A Namespace and the objects in
  `kube-system` stay. The applier does not wait until the objects are gone.
- CloudFormation deletes the call before the target groups and the Pod Identity association it refers to.

A delete whose list the guard refuses deletes nothing. This happens only when a later guard is stricter than the one
that applied the list. The applier writes the reason at log level ERROR and still reports success, so a stack delete
or rollback is not held up. Those objects then stay in the cluster. No alarm reads that line.

### Content guard

The applier refuses the whole list before its first call when one object breaks a rule. `contentProblems()` and
`check()` in `automation/src/k8s-apply.ts` hold the full list. Its groups:

- **Kinds.** Only the kinds of `KINDS`, each at its one apiVersion, with DNS-1123 names. `Secret`,
  `CustomResourceDefinition` and `Pod` are refused with a reason.
- **System namespaces.** Nothing in `default` or `kube-*`, except exactly the ConfigMap `kube-system/amazon-vpc-cni`.
- **RBAC.**
  - A binding whose `roleRef` is no Role or ClusterRole of the same list, or that names a `system:` group or user.
  - A Role or ClusterRole whose name does not start with `bbb-`. So the list neither binds nor overwrites a built-in
    role such as `cluster-admin`, `admin`, `edit` or `view`.
  - A role with a wildcard, `escalate`, `bind` or `impersonate`.
  - A role on `secrets`, `serviceaccounts/token`, `pods/exec`, `pods/attach`, `pods/portforward` or `nodes/proxy`.
- **Volumes.** A PersistentVolume with `hostPath` or `local`. A host path or a projected `serviceAccountToken` volume
  in a pod template.
- **Pod privileges.**
  - `hostPID`, `hostIPC`, or a privileged container.
  - A capability other than `NET_ADMIN` and `NET_BIND_SERVICE`, or host network outside `bbb-media` and `bbb-turn`.
  - A pod template without `automountServiceAccountToken: false`, or with `ephemeralContainers`.
  - `allowPrivilegeEscalation: true`, `seccompProfile` `Unconfined` or `Localhost`, and the seccomp annotations.
  - `seLinuxOptions`, `appArmorProfile` `Unconfined` or `Localhost`, and the AppArmor annotations.
- **Seccomp.** Outside `bbb-media` and `bbb-turn` every container runs under `seccompProfile` `RuntimeDefault`, its own
  or the pod's. The slots and coturn leave it unset, as on ECS.
- **Placement.**
  - A pod template in `bbb-media` carries the label `bbb-generation` `gN` and selects exactly the pool `bbb-gN`.
  - One in `bbb-turn` selects `turn`.
  - Each tolerates only its pool's taint (`bbb-generation=gN:NoSchedule`, `bbb-role=turn:NoSchedule`). A pod template
    elsewhere tolerates nothing.
  - Refused everywhere: `nodeName`, `nodeAffinity` on `karpenter.sh/nodepool`, and the label `bbb-generation` outside
    `bbb-media`.
- **Services and bindings.**
  - A Service of a type other than `ClusterIP`, or with `externalIPs`.
  - A TargetGroupBinding without a target group ARN, with `spec.networking`, or outside the cluster's region.
  - Target groups of more than one account or region in one list.
- **Secrets in plain values.**
  - An environment variable whose name says secret, without a `secretKeyRef`. `envFrom` of a ConfigMap.
  - A secret flag with a literal value in `command`, `args`, or the `exec` command of a probe or a `postStart` or
    `preStop` hook. `--static-auth-secret=$TURN_SECRET` passes.
  - A URL with a password, or with a secret query or fragment parameter, in env values, `args` and ConfigMap data.

The name rule matches `SECRET`, `PASSWORD`, `PASSWD`, `TOKEN`, `PASSPHRASE`, `CREDENTIAL`, `CRED` and `CREDS`. It also
matches the words `KEY`, `KEYS`, `PWD` and `PASS`, a word that ends in `KEY` or `KEYS`, and an acronym before `Key` or
`Pwd`. Digits for letters (`S3CRET`, `PA55`, `CR3DS`) and a trailing digit (`SIGNING_KEY1`) count too.
`BBBRECORDER_LIVEKIT_APIKEY`, `DATABASE_CREDENTIALS_VERSION` and `SMTP_CREDENTIALS_VERSION` are allowed by name. A name
that is not printable ASCII is refused.

The URL rule covers these forms:

- `scheme://user:password@host`.
- A JDBC URL with or without `//`, with the password in its query or after a `;` (SQL Server, H2).
- A user with a password before a host without a scheme (`admin:...@db.example.com:5432/bbb`). The pair must start the
  value or follow a space, a quote, `=`, a comma, a semicolon or a bracket.
- A password after `mailto:`, `sip:`, `sips:`, `xmpp:`, `im:` or `pres:`.
- A password with no user before a host (`:...@cache.example.com:6379`).
- A percent-encoded secret name in a query (`p%61ssword=...`).
- Every URL of a value is read, also a second URL inside the query of a first one.

These pass:

- A user without a password after `mailto:` and the other user schemes, and an image digest (`redis:7@sha256:...`).
- A file flag whose value is an absolute path without a space (`--tls-key-file=/etc/tls/key.pem`).
- A port followed by a comma or semicolon and an e-mail address (`https://help.example.com:8443,support@example.com`),
  also after an IPv6 host in brackets. This exception holds for its own URL only.

**What the guard does not catch.**

- A secret under a name without these words (`JWT`, `PSK`, `SALT`, `DSN`).
- A secret inside a shell script of `command` or `args`.
- A password that starts with one to five digits and a comma or semicolon (`https://u:8443,x@db`). A user and
  password after that comma or semicolon are still refused.
- A credential in another form, such as Oracle `jdbc:oracle:thin:user/password@host` or libpq `password=...` outside
  a URL.
- An unset `allowPrivilegeEscalation`. coturn needs it for its file capability, and the slots keep it as on ECS. Pod
  Security `restricted` refuses escalation and `Unconfined` at admission in `bbb-frontend` only. In `bbb-media` and
  `bbb-turn` the applier's rule is the only one.
- The generation of a slot is its label `bbb-generation`. A list that changes the label, pool and toleration together
  makes a slot of that other generation. Which generations exist is set by the configuration and
  `generations.lock.json`.
- A pod without the label `bbb-generation`, on the pool `turn` with the `turn` toleration, passes in `bbb-turn`. The
  guard cannot tell it from coturn.
- The list and its `TargetGroups` come from the same synth. The rule catches a mistake in a manifest or the
  configuration, not a template written against the account.

**Refused although no secret is in it.** A text such as `Contact:ops@example.com` reads as a user and a password. A
listen address such as `--listen=:8080@eth0` reads as an empty user and a password.

## Generation guard

`EksGenerationGuard` in `cdk/lib/eks-media-stack.ts` has the construct id `GenerationGuard`, as on ECS. One custom
resource lists every slot of every generation and names its own kube function.

- A deploy that removes a slot whose Deployment `slot-gN-k` has replicas above 0 or any pod fails at the update. A pod
  being deleted counts. CloudFormation rolls the stack back before its cleanup deletes the generation's applier call.
- Deleting the resource fails while a slot runs, unless the whole stack is being deleted.
- The helper (`generationGuardEks`) runs outside the VPC. It may invoke only that kube function and read this stack.
- The kube function (`KUBE_CALLS=guard`, read only) runs in the isolated subnets with the applier's group. Its access
  entry gives it the Kubernetes group `bbb-generation-guard` and no access policy. `assets/k8s/rbac.json` lets it read
  the Deployments and pods of `bbb-media` and the nodes.
- The guard waits for every applier call of the slots, so it is deleted before them.

Terraform builds the same in `terraform/modules/media/guard.tf`. A Terraform teardown needs `teardown_until` as on ECS
([terraform/README.md, Teardown](../terraform/README.md#teardown)). The guard's general rules are in
[operations.md](operations.md#generation-guard).

## TURN on eks

`EksTurnService` in `cdk/lib/turn-service.ts` is created by the Media stack as `Turn` when `turn.hosts` is above 0.

- The NLB, its TLS 443 and UDP 3478 listeners, the certificate and the name `<turn.label>.<domain>` are those of ECS.
- The target groups are of type `ip` with the tag `eks:eks-cluster-name`. TCP has `preserve_client_ip.enabled`, as an
  instance target group keeps the client's address.
- The security groups are the Network stack's TURN groups, unchanged.

One applier call applies `assets/k8s/turn-nodes.json` and `assets/k8s/turn-coturn.json`:

- NodeClass `bbb-turn`: the public subnets, the TURN host group alone, a public IPv4 per node (no Elastic IP), the
  stage key on a 30 GiB root volume, and `snatPolicy` `Disabled`.
- NodePool `turn` with static capacity: `turn.hosts` nodes (limit one more) of `turn.instanceType`, on-demand in both
  zones, tainted for coturn alone.
- A TURN node is not replaced when it drifts, for example to a new AMI. It is replaced when it expires after
  `eks.nodeMaxAgeHours`. Its relayed calls then reconnect through another host, as on ECS when a host leaves.
- coturn in `bbb-turn`: a Deployment of `turn.hosts` pods in the host network, one per node, one restarted at a time
  (PodDisruptionBudget `maxUnavailable: 1`).
- Each coturn pod is kept 300 s after it leaves, while the NLB drains its address.
- The container runs the entry point and arguments of the ECS task, with the node's public IPv4 from IMDSv2. Its root
  filesystem is read-only, and every capability but `NET_BIND_SERVICE` is dropped.
- `TURN_SECRET` comes from Secrets Manager through the Secrets Store CSI driver, with a Pod Identity role that reads
  exactly the TURN secret. No manifest and no template holds its value.
- Two TargetGroupBindings fill the NLB's target groups with the nodes' addresses.

The prefix list of own hosts and its rule quota are in [turn.md](turn.md#the-prefix-list-of-own-hosts).

### Source ports and snatPolicy

With `snatPolicy` `Random`, Auto Mode's default, a node rewrites the source port of packets that a host-network pod
sends to an address outside the VPC. On a TURN node that moved coturn's relay ports outside `turn.relayPorts`. On a
slot node it moved the ports the SFU sent to the TURN node's public address. TURN then refused those ports, and the
forced-relay test failed.

So both NodeClasses set `snatPolicy` `Disabled`:

- `bbb-turn` always.
- `bbb-media` when `turn.hosts` is above 0. Without TURN hosts it stays `Random`, the value Auto Mode stores when the
  field is absent.
- `bbb-frontend` keeps the default.

The field is in the manifest, so the applier owns it and its forced apply restores it.

With `Disabled` a node's pods outside the host network send from their private address and reach nothing outside the
VPC. On a slot node or a TURN node only two pods run outside the host network: the Secrets Store driver, which talks
to the Kubernetes API inside the VPC, and its AWS provider. The provider reaches Secrets Manager through the interface
endpoint below. The slot pod, coturn, Fluent Bit, the CloudWatch agent and the EFS CSI node run in the host network and
keep the node's public IPv4.

Measured with `Disabled`: the forced-relay test passed 4 of 4 with `relay, relay` for both test clients. The flow log of
the slot node's interface showed every flow from the SFU to the TURN node with a source port from 16384 to 32768 (the
SFU's range) and no `REJECT`.

A running node keeps its `snatPolicy` until it is replaced, because drift is blocked (budget 0). This matters when TURN
is turned off: `turn.hosts` 0 removes the Secrets Manager endpoint and sets `bbb-media` back to `Random`, but slot
nodes started with `Disabled` keep it. A slot pod scheduled on such a node cannot mount its secrets. Replace the slot
nodes first, with one scale-in to 0 and out again or a swap in the maintenance window. Or keep the TURN hosts until
those nodes are gone.

### Secrets Manager endpoint

With platform eks and `turn.hosts` above 0, the Network layer adds a Secrets Manager interface endpoint:

- In both public subnets, with private DNS.
- Its own security group admits TCP 443 from the BigBlueButton, frontend and TURN node groups, from no address, and
  has no way out.
- Its policy allows `secretsmanager:GetSecretValue` and `secretsmanager:DescribeSecret` on this account's secrets in
  the region, for principals of this account. Each principal still needs its own IAM grant.

Its private DNS name answers for the whole VPC, so the Secrets Store providers of the frontend and slot nodes read
their secrets through it too. That is why all three node groups may reach it. Without TURN hosts there is no endpoint.
Its price is in [costs.md](costs.md#prices-per-item).

Known limits: the policy is account-wide. A condition on the Pod Identity session tag `eks-cluster-name` is possible
and not built. checkov does not flag `0.0.0.0/0` on 443 in the endpoint's group, so
`terraform/tests/data.tftest.hcl` and `tools/parity-check.mjs` check it.

### Kernel port range on the nodes

On a TURN node the kernel's range of outgoing source ports stays at the default 32768 to 60999. It covers
`turn.relayPorts` (49152 and above). On ECS the TURN hosts' user data sets 32768 to 49151
(`assets/turn/cloud-config.yaml`). An outgoing connection of the node can then hold a relay port while it lasts, and
coturn cannot relay on that port meanwhile. No collision has been seen.

No allowed way sets the range:

- Auto Mode nodes take no user data.
- Kubernetes refuses a `net.*` sysctl on a pod in the host network (kubernetes/kubernetes#118702).
- The applier refuses the privileged container that an init container would need to write it.
- A NodeClass's kernel settings (`advancedCompute.kernel.sysctl`) accept neither `net.ipv4.ip_local_port_range` nor
  `net.ipv4.ip_local_reserved_ports` (EKS User Guide, Create a Node Class, Supported sysctls).

The schema keeps `turn.relayPorts.from` at 49152 or above.

The same range applies on the slot nodes. nginx of the slot pod listens on the fixed ports 48081, 48082, 48083 and
48087 of its image (`/etc/nginx/conf.d/default.conf`, `cdk/test/node-ports.test.ts`), inside 32768 to 60999. No other
fixed port of the slot pod lies in that range (`cdk/test/fixtures/auto-mode-node-listeners.json`).

If an outgoing connection holds one of these ports, nginx fails with `bind() to 0.0.0.0:48082 failed (98: Address in
use)`. Kubernetes restarts the container. On the test stages this happened now and then, and the pod became ready after
one restart. A port held longer keeps the slot unready until the scaler marks it broken after
`scaler.startTimeoutMin`. The ports are the image's and the range is the node's, so no setting of this app moves
either.

### TURN node swap

A change of the NodeClass `bbb-turn` marks the TURN nodes `Drifted`. The NodePool `turn` allows no disruption for
drift (budget `nodes: 0` for `Drifted`), so the node stays, and the NodePool reports `DisruptionBlocked`. A NodeClass
change reaches a running TURN node only when the node is replaced.

The scale operations of a static NodePool bypass the disruption budgets (EKS User Guide, Static Capacity Node Pools).
Drift is not a criterion of the scale-in. Upstream Karpenter's static deprovisioning controller removes NodeClaims
without a ProviderID first, then empty nodes, then the node with the lowest rescheduling cost times remaining lifetime
(kubernetes-sigs/karpenter, `pkg/controllers/static/deprovisioning/controller.go`). Auto Mode runs its own build of
Karpenter, which is not public.

So `turn.hosts` up by one and down by one leaves the choice of node to the scale-in. If the scale-in removes the only
node with a running coturn, TURN is down for about 3 minutes. The swap that does not depend on that choice, for a stage
with `turn.hosts` N:

0. Check that the NodeClass is valid. This prints `True`:
   `kubectl get nodeclass bbb-turn -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'`.
   An invalid NodeClass stops every start in the pool, and step 1 then waits without end.
1. Set `turn.hosts` to N+1 and deploy. Wait until the new node is `Ready`, its coturn pod is `Ready`, and both TURN
   target groups list its address as healthy (`kubectl -n bbb-turn get pods -o wide`, `aws elbv2 describe-target-health`).
2. List the NodeClaims of the NodePool `turn` (`kubectl get nodeclaims -l karpenter.sh/nodepool=turn`). Delete each one
   whose condition `Drifted` is `True`, one at a time: `kubectl delete nodeclaim <name>`. A manual deletion is not
   limited by the NodePool's budgets (Karpenter documentation, Disruption, Manual methods). Karpenter drains the node,
   and the static NodePool starts a replacement with the new NodeClass, so N+1 nodes stay. Wait as in step 1 before the
   next one.
3. Set `turn.hosts` back to N and deploy. Every remaining node runs the new NodeClass, so it does not matter which one
   the scale-in removes.

With Terraform, deploy is `terraform -chdir=terraform apply -var config=<stage>`. kubectl needs an access entry
(`eks.adminRoleArn`) and a way to the private Kubernetes API endpoint from inside the VPC.

Measured with the Terraform form: steps 1 to 3 with a drifted TURN node, with 109 probes in 26 minutes and none without
a healthy TURN target. Step 2 took 5.7 minutes, most of it coturn's 300 s `preStop`.

## Node expiry

Karpenter deletes a pod of an expiring node so that the pod's grace ends at the node's deadline. The deadline is the
expiry plus the NodePool's `terminationGracePeriod`. The media NodePools set `terminationGracePeriod` to twice
`eks.forcedDrainHours`: the pod's grace plus `eks.forcedDrainHours`. So Karpenter deletes a slot pod only
`eks.forcedDrainHours` after the node's expiry, and until then the pod stays in its target groups.

The scaler treats a slot pod on a node with the taint `karpenter.sh/disrupted` like a pod being deleted. Karpenter sets
that taint when the node's NodeClaim gets its deletionTimestamp. The scaler then:

1. cordons the slot in Scalelite in its next run,
2. lets the meetings end and waits `scaler.quietMin`,
3. deletes the empty pod with a grace of 30 s. The Deployment starts its successor on another node.

The scaler reads the taint from the node list it already reads (ClusterRole `bbb-scaler-nodes`). A meeting that runs
longer than `eks.forcedDrainHours` after the expiry ends when Karpenter deletes the pod.

Measured with the Terraform form, with `eks.nodeMaxAgeHours` 360 and `eks.forcedDrainHours` 72:

- Auto Mode accepted the NodePool `bbb-g1` with `expireAfter` 360h and `terminationGracePeriod` 144h.
- The NodeClaim of a slot's node was deleted by hand under an open meeting. That gives the state of an expiry without
  waiting 360 hours.
- The scaler cordoned the slot 8 s after the NodeClaim's deletion. The meeting ran on for 19 min without a failed probe.
- 10 min after its end (`scaler.quietMin`) the scaler deleted the empty pod, 71.5 hours before Karpenter would have.
  The successor started on a new node and was enabled in Scalelite.

`automation/test/scaler/eks-sim.test.ts` simulates the parts not measured (see
[Limits and what is not shown](#limits-and-what-is-not-shown)).

## Recordings container start

The recordings container's supervisord programs `rap_starter` and `rap_caption_inbox` watch
`/var/bigbluebutton/recording/status/{ended,archived,recorded}` and `/var/bigbluebutton/captions/inbox`. bbb-web's
entry point creates them in the shared volume. If the recordings container starts first, both programs end with
`Failed to watch ... (Errno::ENOENT)`. supervisord gives up after its retries (`FATAL`), and the container stays
`Ready`. That slot then processes no recording.

So the container runs `mkdir -p` of these four directories before the image's `/entrypoint.sh`, on ECS and eks
(`RECORDINGS_START` in `cdk/lib/bbb-slot-generation.ts`).

On eks a liveness probe also checks both programs (`RECORDINGS_LIVENESS` in `cdk/lib/k8s-slots.ts`):

- `supervisorctl status rap_starter rap_caption_inbox` ends with 3 on `STOPPED`, `EXITED` or `FATAL`.
- It runs every 60 s from 120 s after the start. After 3 failures the container restarts with a grace of 60 s instead
  of the `preStop` sleep.
- A restart ends the recording jobs running in that container.

ECS has no such check. There an unhealthy essential container would replace the whole base task and end its meetings.
So on ECS a lost start shows only as a slot whose recordings are not processed, and nothing detects it.

Measured on eks: 9 of 9 slot pod starts without `Failed to watch`, both programs `RUNNING`, 0 restarts of the
recordings container. The first recording passed the recording checks.

While the cause of a `FATAL` stays, the probe restarts the container about every 4 minutes. No alarm says so. Only the
container's restart count shows it.

## Recordings on eks

The configuration refuses `recording.offHost` true with platform eks, in the CDK loader and the Terraform form alike
(`config/invalid/eks-offhost.json`, `EKS_NO_RECORDING_WORKER` in `cdk/lib/config.ts`). No recording worker reads
`/handoff` on eks. The hosts would hand off recordings that nothing processes, and the scaler would look every minute
for a hand-off files function that eks does not have.

The objects for the hand-off stay built and tested for a later eks recording worker. The EFS CSI driver's role may
mount and write the `handoff` access point, which the slot pods' volume `bbb-<g>-handoff` names.

Recording concepts and retention are in [recordings.md](recordings.md).

## Container logs

The Frontend layer installs the EKS add-on `amazon-cloudwatch-observability` (`containerLogs()` in
`cdk/lib/frontend-eks.ts`, version from `eks.lock.json`). Its Fluent Bit and CloudWatch agent run on every node,
including the tainted media and TURN nodes, through the add-on's default toleration.

They write to four log groups the layer makes first, with the stage's retention and key:

| Log group | Content |
| --- | --- |
| `/aws/containerinsights/bbb-<stage>/application` | Every container's output: Greenlight, Scalelite, the slot containers, coturn. A line names its namespace, pod and container. |
| `/aws/containerinsights/bbb-<stage>/dataplane` | Container Insights |
| `/aws/containerinsights/bbb-<stage>/host` | Container Insights |
| `/aws/containerinsights/bbb-<stage>/performance` | Container Insights |

- The add-on's Pod Identity (service account `cloudwatch-agent`) may create log groups and streams and write only
  under `/aws/containerinsights/bbb-<stage>/`. It also has three reads that have no resource-level permission
  (`ec2:DescribeTags`, `ec2:DescribeVolumes`, `logs:DescribeLogGroups`).
- Its configuration turns Application Signals' auto monitor off. On by default, it would put tracing agents into every
  Deployment behind a Service, through the operator's pod webhook.
- The Frontend objects are applied after the add-on, so the first pods' lines reach CloudWatch.
- A container prints what ECS sends to `/bbb/<stage>/<name>`. No pod has a secret in a plain environment value.
- The add-on goes before its log groups on teardown, so no shipper recreates a group without key and retention.

What each service logs and which settings quiet it is in [security.md](security.md#what-the-services-log).

## Alarms and dashboard

`eksOperations()` in `cdk/lib/operations.ts` builds them in the Scaler stack, beside the scaler's own. With
`config/valid/eks.json` there are 29 alarms: 11 of the scaler and 18 of what serves participants
(`cdk/test/eks-operations.test.ts`). The topic lets CloudWatch publish for `scaler-*`, `frontend-*`, `data-*` and
`media-*`.

The scaler's alarms of platform ecs exist on eks with the same metrics, thresholds and missing-data rules:
`scaler-errors`, `-heartbeat-missing`, `-probe-errors`, `-probe-throttles`, `-drain-too-long`, `-generation-empty`,
`-own-hosts-drift`, `-start-failed` and `-host-too-old`. Two are eks only:

- `scaler-kube-errors`: errors of the kube function.
- `scaler-nodes-without-external-ip`: the scaler writes `NodesWithoutExternalIp` in every run, also when it could not
  read the list. It counts the nodes of running slot pods and TURN nodes without an ExternalIP. The alarm fires when it
  is above 0 for 3 of 3 minutes, with missing data not breaching.

`scaler-own-hosts-drift` fires when the prefix list `bbb-<stage>-own-hosts` stays off its target for 3 minutes. A node
without an ExternalIP is not in the target, so it raises `scaler-nodes-without-external-ip` instead. The scaler log
names it, and `kubectl get nodes -o wide` shows its addresses (column EXTERNAL-IP).

Not on eks: `scaler-retention-errors` and `scaler-retention-missing` (no retention run, no metric `RecordingsExpired`),
and the recording alarms of `recording.offHost`.

The other alarms, against the table of platform ecs in
[cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms):

| Alarm | Against platform ecs |
| --- | --- |
| `frontend-5xx`, `frontend-greenlight-targets`, `frontend-scalelite-targets`, `frontend-scalelite-internal-targets`, `data-aurora-*`, `data-valkey-*` | the same |
| `frontend-<workload>-pods` (5) | in place of `frontend-<service>-tasks`: fewer than 1 running pod of the Deployment for 5 minutes, from Container Insights (`pod_cpu_utilization` sample count per pod) |
| `media-turn-targets` | the lower healthy count of the TURN NLB's two groups under `turn.hosts` for 10 minutes (no Auto Scaling group on eks) |
| `media-turn-cpu` | coturn's share of its node's CPU over 80 % for 15 minutes |
| `media-node-age` | eks only: the oldest node (`HostAgeHours`) at `eks.nodeMaxAgeHours` minus `scaler.drainNotifyHours` or older for 30 minutes, so still holding meetings. Auto Mode ends it at `eks.nodeMaxAgeHours` plus `eks.forcedDrainHours`. |

Without TURN hosts the two TURN alarms are left out. Nothing alarms on the slot target groups, because the scaler
watches them as on ECS. The applier has no alarm, because a failed call fails the deploy.

The dashboard `bbb-<stage>` has the widgets of ECS, with running pods and pod CPU in place of Fargate tasks and CPU.
The kube function's errors sit beside the scaler's. It has no recording retention and no recording hand-off widget,
because neither function exists on eks.

## Terraform form

The Terraform root module builds the same seven layers with `-var eks_preview=true`. `tools/parity-check.mjs` compares
the plan with the CDK app on the variants `config/valid/eks*.json`, and `tools/config-parity.mjs` compares the refusal
word for word.

| Layer | Where |
| --- | --- |
| Network | `terraform/modules/network`, with `aws_vpc_endpoint.secrets_manager` when there are TURN hosts |
| Cluster | `terraform/modules/cluster/eks.tf` and `k8s.tf`. `aws_lambda_invocation.k8s_apply` hands the applier the same filled manifests of `assets/k8s/`. |
| Frontend | `terraform/modules/frontend/eks.tf`: the Kubernetes objects, Pod Identity, add-ons and container log groups. Three calls: `aws_lambda_invocation.k8s_frontend`, `k8s_setup`, `k8s_greenlight`. |
| Media | `terraform/modules/media/eks.tf` calls `terraform/modules/media/k8s-slots` per generation (`aws_lambda_invocation.k8s_slots`, `OnDelete` `delete`). The guard is in `guard.tf`, with its own kube function `aws_lambda_function.guard_kube`. |
| TURN | `terraform/modules/media/turn-eks.tf` and `terraform/modules/media/k8s-turn` (`aws_lambda_invocation.turn_k8s_apply`, `OnDelete` `delete`) |
| Scaler | `terraform/modules/scaler/eks`, called as `module.scaler_eks`. The alarms and dashboard are in `operations.tf`. |

With platform eks, `module.scaler` (the Scaler layer of platform ecs) has no instance, so plan, apply and destroy need
no `-target`. The ECS resources of the shared modules have `count` or a filtered `for_each`. `moved` blocks keep an
existing ECS state where it is, so an ECS stage plans no change. The tests `terraform/tests/media-eks.tftest.hcl`,
`scaler-eks.tftest.hcl` and `turn-eks.tftest.hcl` check the eks modules with the mock provider.

Each generation's `aws_lambda_invocation.k8s_slots` waits for the Pod Identity associations and role policies of every
generation, where CloudFormation waits for those of its own generation only. `depends_on` with `each.key` is refused,
and a reference with `each.key` waits for every instance. The difference is only more waiting.

Terraform destroys a removed generation's call before its target groups and the Pod Identity association it depends
on. A TargetGroupBinding whose target group is destroyed first keeps its finalizer and fails to reconcile. The guard
order of Terraform is in
[deploy-terraform.md, Where Terraform differs from the CDK app](deploy-terraform.md#where-terraform-differs-from-the-cdk-app).

## Teardown checks

Auto Mode creates instances, volumes, network interfaces and launch templates that EC2 leaves out of its lists unless
asked with `--include-managed-resources`. A check without that flag can find nothing while a node still runs. The
container log groups `/aws/containerinsights/bbb-<stage>/*` can come back after a teardown, because the log shipper may
create them while it still runs.

After a teardown, run these read-only checks. Each must print nothing, and `aws eks list-clusters` must not list
`bbb-<stage>`:

```
aws ec2 describe-instances --include-managed-resources --filters Name=tag:eks:eks-cluster-name,Values=bbb-<stage> Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down --query 'Reservations[].Instances[].[InstanceId,State.Name]' --output text --region eu-central-1
aws ec2 describe-volumes --include-managed-resources --filters Name=tag:eks:eks-cluster-name,Values=bbb-<stage> --query 'Volumes[].[VolumeId,State]' --output text --region eu-central-1
aws ec2 describe-network-interfaces --include-managed-resources --filters Name=vpc-id,Values=<vpc id> --query 'NetworkInterfaces[].[NetworkInterfaceId,Status,Description]' --output text --region eu-central-1
aws ec2 describe-launch-templates --include-managed-resources --filters Name=tag:eks:eks-cluster-name,Values=bbb-<stage> --query 'LaunchTemplates[].LaunchTemplateName' --output text --region eu-central-1
aws eks list-clusters --region eu-central-1
aws logs describe-log-groups --log-group-name-prefix /aws/containerinsights/bbb-<stage>/ --query 'logGroups[].logGroupName' --output text --region eu-central-1
aws logs describe-log-groups --log-group-name-prefix /aws/eks/bbb-<stage>/ --query 'logGroups[].logGroupName' --output text --region eu-central-1
```

The load balancers and target groups are checked as on ECS
([deploy-cdk.md, Tear down](deploy-cdk.md#tear-down)).

## Limits and what is not shown

Limits of the design are in the sections above. These parts have not been shown on a running stage:

- Karpenter's own expiry path after `expireAfter`, its deletion of the pod at the deadline, and the scaler with a
  meeting still open at that deadline. The scaler deletes the pod only after the last meeting.
- The TURN delete with `OnDelete` `delete`: nodes ending, the finalizers of the NodeClass and of a TargetGroupBinding
  whose target group is deleted in the same run.
- The ERROR level of a refused delete in the Lambda log.
- A restart of the recordings container by its probe after a real `FATAL`.
- The generation guard refusing a deploy on a cluster.
- The alarm `scaler-nodes-without-external-ip` firing. It is built from code and tested with fakes.
- The Container Insights metric names and dimensions the alarms read. They come from the CloudWatch documentation.
- Whether the observability add-on needs more rights than the reduced set above.
- That the NetworkPolicies of `bbb-frontend` take effect.
- A `terraform destroy` without `-target` of an eks stage.

A new pod may start without its NetworkPolicies for a short time. In the standard mode of the VPC CNI a new pod starts
with "default allow" until its policies are applied (EKS User Guide, Restrict Pod network traffic). The Auto Mode pages
name no such window, so this is inferred, not measured. In that window a `bbb-frontend` pod is bounded only by the
nodes' security group `TaskSecurityGroup`.

The scaler's two calls when it releases a slot, the DELETE and then replicas 0, are not atomic. If replicas 0 fails
after the DELETE, the next run sees the replacement pod `Pending` with desired 1 and goes on from there.
