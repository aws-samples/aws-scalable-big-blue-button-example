# Architecture

One stage of the deployment runs in one AWS account, in eu-central-1, in one VPC over two Availability Zones
(eu-central-1a and eu-central-1b). The VPC has public subnets for the load balancers, the hosts and the Fargate
tasks, and isolated subnets without a route to the internet for the data stores. There is no NAT gateway. The CDK app
([cdk/](../cdk/README.md)) and the Terraform form ([terraform/](../terraform/README.md)) build the same resources.

![Overview of one stage](diagrams/overview.svg)

## Components

- **Front end.** An internet-facing Application Load Balancer (ALB) ends TLS for `conference.<domain>` (Greenlight),
  `scalelite.<domain>` (Scalelite) and `*.bbb.<domain>` (the BigBlueButton hosts). Greenlight and the Scalelite
  services run as Amazon ECS tasks on AWS Fargate. A second, internal ALB serves the same names inside the VPC through
  three private hosted zones, so that Greenlight, Scalelite, the scaler and the BigBlueButton hosts reach each other
  without leaving the VPC ([Internal load balancer and private names](#internal-load-balancer-and-private-names)).
- **Media.** Each BigBlueButton host is an Amazon EC2 instance in the same ECS cluster. It runs the BigBlueButton
  community container images as ECS tasks and has a fixed name `gN-k.bbb.<domain>`. Audio and video go straight to the
  host's public IPv4 address over UDP ([BigBlueButton hosts](#bigbluebutton-hosts)).
- **TURN.** For participants whose network blocks UDP, coturn on EC2 hosts of its own relays the media, behind a
  Network Load Balancer at `<turn.label>.<domain>` (TURN over TLS on 443, TURN over UDP on 3478). The same coturn
  answers STUN, so no third party learns a participant's address ([turn.md](turn.md)).
- **Data.** Amazon Aurora PostgreSQL Serverless v2 (Greenlight and Scalelite, each with its own database user),
  Amazon ElastiCache for Valkey, and Amazon EFS for the recordings. One AWS KMS key per stage encrypts them, the
  secrets and the log groups.
- **Scaler.** AWS Lambda functions: the scaler runs every minute and decides how many BigBlueButton hosts run; a
  probe inside the VPC makes its calls to Scalelite and to the hosts; a nightly retention run deletes recordings
  after their retention period ([operations.md](operations.md), [recordings.md](recordings.md)). Alarms mail the
  operator through Amazon SNS, and one CloudWatch dashboard per stage shows them
  ([cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms)).
- **Mail.** Greenlight sends mail through Amazon SES from `noreply@<domain>`.

The versions of every component are pinned in files, not in this text: the container images by digest in
[images.lock.json](../images.lock.json), the BigBlueButton generations in
[generations.lock.json](../generations.lock.json), Aurora and Valkey in `cdk/lib/data-stack.ts` (`AURORA_VERSION`,
`VALKEY_VERSION`), and the host AMI parameter in `cdk/lib/bbb-slot-generation.ts` (`ECS_AMI`).

## Diagrams

Each diagram has a draw.io source with the same name beside it; [diagrams/SOURCES.md](diagrams/SOURCES.md) says how
to edit them. The overview is at the top of this file
([source](diagrams/overview.drawio)).

Network and traffic ([source](diagrams/network-and-traffic.drawio)):

![Network and traffic](diagrams/network-and-traffic.svg)

Scaling and generations ([source](diagrams/scaling-and-generations.drawio)):

![Scaling and generations](diagrams/scaling-and-generations.svg)

Deployment ([source](diagrams/deployment.drawio)):

![Deployment](diagrams/deployment.svg)

## Stacks and their order

One stage is seven CloudFormation stacks named `Bbb-<stage>-<layer>`. Every resource carries the tags `project`
(`scalable-bigbluebutton`), `stage` and `owner` (`tags.owner` of the configuration).

| Stack | Holds | Takes values from |
| --- | --- | --- |
| Network | VPC over two zones (public and isolated subnets, no NAT gateway), security groups, S3 gateway endpoint. On platform eks with TURN hosts also a Secrets Manager interface endpoint. | none |
| Data | KMS key of the stage, Aurora PostgreSQL, Valkey, EFS (recordings and Greenlight's uploads), secrets, VPC flow log | Network |
| Registry | Amazon ECR repositories and pull-through cache rules for the upstream images | Network |
| Cluster | ECS cluster `bbb-<stage>` with Container Insights, Fargate capacity provider, Cloud Map namespace | Network, Data |
| Frontend | public and internal ALB, ACM certificates, Route 53 records and private zones, Scalelite, Greenlight, SES, the deploy helpers greenlight-setup, smtp-password and db-users | Network, Data, Registry, Cluster |
| Media | BigBlueButton slots (hosts, their tasks, target groups and ALB rules), the deploy helpers default-presentation and generation-guard, TURN behind its NLB (with `turn.hosts` above 0), Collabora (with `collabora.enabled`), the recording hand-off (with `recording.offHost`) | Network, Data, Registry, Cluster, Frontend |
| Scaler | the scaler and its probe, schedules, lifecycle rule, topic, alarms, the stage's dashboard. While the stage records or holds recordings: the retention run, its probe and the recording files function. | Network, Data, Cluster, Frontend, Media |

CloudFormation creates the stacks in this order and deletes them in the opposite order (`DEPENDS_ON` in
`cdk/lib/app.ts`).

## BigBlueButton hosts

The Media stack holds the slots of one generation (`bbb.generation`). During a version change it holds the slots of
two ([Changing the BigBlueButton version](operations.md#changing-the-bigbluebutton-version)). A generation has
`bbb.maxHosts` slots, `gN-1` to `gN-maxHosts`. Odd slots are in zone a, even slots in zone b.

Each slot has:

- an Auto Scaling group of 0 or 1 instance with its own launch template;
- its own target group behind the host rule `gN-k.bbb.<domain>` of each ALB, public and internal;
- two ECS daemon services in host network mode, the base task and the meet task, with the slot's name as `DOMAIN`.

Public TLS ends at the ALB with the wildcard certificate `*.bbb.<domain>`. WebRTC media goes straight to the host's
public IPv4 address over UDP, ports 16384 to 32768. Only the scaler switches a slot on, by setting its desired
capacity to 1.

**The host.** It boots the ECS-optimized Amazon Linux 2023 AMI unchanged. Its launch template names the SSM parameter
`resolve:ssm:/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id` (`ECS_AMI` in
`cdk/lib/bbb-slot-generation.ts`), which EC2 resolves at each launch. A host started after a new ECS AMI is published
boots that AMI without a deploy. Running hosts keep theirs, and `generations.lock.json` does not cover the AMI. IMDSv2
is required, and the root volume is an encrypted 130 GiB gp3 volume (`ROOT_VOLUME_GIB`).

**Its files.** The cloud-config comes from `assets/bbb-host/`, which Terraform shares. It writes only files: the ECS
agent settings and the configuration files that `assets/bbb-host/host-files.json` mounts into the containers. The
images are the BigBlueButton community images of one host image set in `images.lock.json`, each pinned by digest.

**Its user data.** EC2 takes at most 16 KB of user data. Synth stops when a slot host's user data (gzip, base64) is
not below 75 % of it, 12,288 bytes (`USER_DATA_LIMIT` and `USER_DATA_HEADROOM` in `cdk/lib/bbb-host.ts`). The
Terraform plan checks the same limit. `node tools/cloud-config-check.mjs` prints each host's size after a synth.

**Frozen generations.** A change to a generation's task definitions or services restarts the tasks and ends the
meetings on its hosts. `generations.lock.json` holds a hash of each generation, and
`cdk/test/generation-freeze.test.ts` fails on any change.

- `"deployed": true` marks a generation that a stage serving users runs. A change to it must be a new generation.
- `"deployed": false` marks a generation that only proof runs and test stages run. A meant change updates its hash
  there. An update of a stage that runs it then restarts its host tasks and ends the meetings on them.

Changed host files reach only new instances ([Operations](operations.md#runbook)).

## Internal load balancer and private names

Besides the internet-facing ALB, the Frontend stack runs an internal ALB in the isolated subnets. It listens on HTTPS
443 only, with TLS 1.3 and 1.2 and the same ACM certificates as the public ALB (`conference.<domain>` with
`scalelite.<domain>`, and `*.bbb.<domain>`). Its security group admits 443 only from the Fargate tasks, the scaler's
probe and the BigBlueButton hosts. Nothing on the internet reaches it.

Three private hosted zones in the VPC, named exactly `scalelite.<domain>`, `bbb.<domain>` and `conference.<domain>`,
point those names at the internal ALB. The public zone keeps pointing them at the public ALB. A private zone is never
named after the parent domain, because it would hide every public record below that name from the VPC.

Inside the VPC this gives the following paths:

- Greenlight calls `https://scalelite.<domain>/bigbluebutton/api/`, so the recording links Scalelite builds start
  with `https://`.
- The Scalelite poller and the scaler's probe reach each slot's API at `https://gN-k.bbb.<domain>/` without leaving
  the VPC, also when `allowedIngressCidrs` is a short list.
- Each host loads its default presentation from its own name through the internal ALB and its own slot rule
  ([The stage's copy of default.pdf](#the-stages-copy-of-defaultpdf)).
- bbb-web calls Greenlight's `meetingEndedURL` (`https://conference.<domain>/meeting_ended?token=...`) at each meeting
  end and loads a room's presentation from Greenlight.
- The Scalelite importer calls `https://conference.<domain>/recording_ready` after each import.

The hosts' and tasks' public IPv4 addresses change with each launch and are not on a short `allowedIngressCidrs`
list. Through the public ALB, these callbacks would not arrive. Greenlight would then never learn of a recording, and
the recording would keep BigBlueButton's state instead of Greenlight's default visibility.

**What the internal ALB forwards to Greenlight.** Only three paths (`INTERNAL_GREENLIGHT_PATHS` in
`cdk/lib/frontend-stack.ts`): `/meeting_ended`, `/recording_ready` and `/rails/active_storage/*`. The last one is a
room's presentation as a signed ActiveStorage link and its redirect. Every other path of `conference.<domain>` answers
404 there, so no host reaches Greenlight's sign-in, API or admin pages. Browsers still use the public ALB.

bbb-web calls a callback URL and loads a presentation only from a public address, unless the host name is listed in
`fetchUrlAllowedLocalHosts`. `assets/bbb-host/bbb-web.custom.properties` lists only `conference.<domain>`. Both callers
check the certificate against the name they call. The internal ALB presents the ACM certificate of
`conference.<domain>`, which Java's trust store (bbb-web) and Ruby's `Net::HTTP` (the Scalelite importer) accept.

**What else the hosts reach there.** The hosts also reach the Scalelite API, whose checksum uses Scalelite's own
secret, which no host holds. They also reach every other slot's API on every path. The risk that follows is in
[security.md, Residual risks](security.md#residual-risks).

The scaler depends on the internal ALB, so no setting leaves it out. Its price is in [costs.md](costs.md).

## Deploy helpers

Five Lambda functions from `automation/` run during a deploy. They come from one zip, which Terraform deploys too.
Each has reserved concurrency 1. Build the zip before the CDK app, from `cdk/`:

```
cd ../automation
npm ci
npm run build
```

- **greenlight-setup** (Frontend stack). Greenlight keeps its registration method and its administrator in its
  database, and its registration starts as `open`. Before the Frontend stack creates the Greenlight service, the
  helper runs a one-off ECS task (`automation/src/greenlight-command.ts`). The task does three things:
  1. It prepares the database as Greenlight's own `bin/start` does.
  2. It sets the site settings `RegistrationMethod`, `DefaultRecordingVisibility` and `BrandingImage` from
     `greenlight.registration`, `greenlight.recordingDefault` and `greenlight.brandingImage`.
  3. It creates the administrator `adminEmail` with Greenlight's own `admin:create`, only when no account has that
     address yet.

  The helper runs again whenever its task definition (image, settings) or `adminEmail` changes. The first password is
  in the secret `GreenlightAdmin...` of the Frontend stack (key `password`). The setup task gets Scalelite's endpoint
  and secret as the Greenlight service does. Without them, a Greenlight command would call the vendor's public test
  server, Greenlight's built-in default.

  `BrandingImage` is the logo Greenlight shows: `greenlight.brandingImage`, or this project's demo logo
  `assets/greenlight/demo-logo.svg` as a `data:` URI. Without it, Greenlight's data migration stores a link to a page on
  github.com, which browsers show as a broken image. A logo uploaded in Greenlight's Admin Panel is shown instead
  while it is attached. Removing it there brings the configured one back.
- **smtp-password** (Frontend stack). Mail goes through Amazon SES. The helper makes an access key for a dedicated IAM
  user that may send only from `noreply@<domain>`. It derives the SMTP password and stores only user name and
  password in a secret. The stack deletes the key with it.
- **db-users** (Frontend stack): [Database users](operations.md#database-users).
- **generation-guard** (Media stack): [Generation guard](operations.md#generation-guard).
- **default-presentation** (Media stack): [The stage's copy of default.pdf](#the-stages-copy-of-defaultpdf).

A new SES account is in the sandbox. It delivers only to verified addresses until you request production access.

### The stage's copy of default.pdf

bbb-web puts a default presentation into every new meeting. It loads it from `https://gN-k.bbb.<domain>/default.pdf`,
the host's own name. Inside the VPC that name resolves to the internal ALB and the slot's rule, so the host's own nginx
answers. The pinned nginx image has that location but not the file. BigBlueButton's docker setup mounts the file from
its repository, and this repository holds no copy of it (LGPL-3.0, upstream content). The deployment brings it to the
hosts without any fetch from the internet at run time.

1. **At deploy time** the helper `default-presentation` (Media stack, outside the VPC) fetches BigBlueButton's
   `default.pdf` from `raw.githubusercontent.com`, at the commit of the pinned version's tag, without redirects. It
   checks the size and SHA-256 that `DEFAULT_PRESENTATION` in `automation/src/default-presentation.ts` pins. Only then
   does it store the file as base64 in the secret `DefaultPresentationSecret...` of the Media stack, under the stage
   key. It may read and write only that secret.
2. **A deploy with an unchanged pin fetches nothing.** GitHub is needed only when a stage is created or the pin
   changes. If the fetch or a check fails, the deploy stops with the reason, for example "default.pdf: the server
   answered 503 (...). The deploy stops; a stage that has the file keeps its stored copy." The stored copy stays as
   it was.
3. **At each meet task start** the ECS agent hands the secret to the one-off container `default-presentation`
   (alpine, no capability, read-only root). It writes the file into `/etc/bbb/nginx/default.pdf` and checks its
   SHA-256. cloud-init creates that file empty at the instance's first start, and nginx mounts it read-only as
   `/www/default.pdf`.
4. **bbb-web starts after the container ended**, also when it failed. Then the file is empty, the container's log
   names the reason, and meetings start without the default slide.

The slot services start only after the helper stored the file, in both forms. `tools/parity-check.mjs` compares that
order. If ECS cannot read the secret at all (deleted, no value yet, the key not usable), the meet task does not start,
and bbb-web with it. ECS then starts the task again until it can, and that host serves no meeting meanwhile. In
Terraform the secret has no value until the helper wrote it. Without that order, a first apply would start the meet
tasks too early and ECS would retry them. In CDK the placeholder value would let them start without the default slide
until their next restart.

**Why a secret and not S3.** The hosts run the ECS-optimized AMI. It is built from the AL2023 minimal AMI and has no
AWS CLI, so nothing on the host could read an object of the stage. The ECS agent reads Secrets Manager for its tasks.
**Why not an image of our own with the file.** Every deploy would need Docker on the deploying machine, and the image
would leave the digest-pinned registry model of `images.lock.json`. The size limit of a secret is in
[security.md, Residual risks](security.md#residual-risks).

## Office files

With `collabora.enabled` true (default false), a presenter can upload office files and BigBlueButton converts them to
PDF. Office files are pptx, docx, odp and the other formats LibreOffice reads. Without the switch only PDF and image
uploads work. bbb-web hands office files to the conversion script of its image, which needs a Collabora address the
deployment does not set.

The switch adds three parts.

- **A Fargate service** with `collabora.desiredCount` tasks (default 1) of 1 vCPU and 2 GiB. It runs the image
  `collabora/code` of `images.lock.json` by digest, task definition family `bbb-<stage>-collabora`. The Terraform form
  names the service `bbb-<stage>-collabora`. The CDK app sets no service name, so CloudFormation makes one from the
  stack and the resource, such as `Bbb-<stage>-Media-CollaboraServiceEA353374-<suffix>`. The tasks run in the public
  subnets with a public IPv4 address (no NAT gateway), for ECR and CloudWatch Logs only. Their security group admits
  only Collabora's port 9980 from its load balancer.
- **An internal Application Load Balancer** in the isolated subnets, with TLS on 443 and the ACM certificate of
  `collabora.<domain>`, validated in your public zone. A private hosted zone `collabora.<domain>` in the VPC points at
  it. Its security group admits HTTPS only from the BigBlueButton hosts. The name has no public record. Only the
  certificate's validation record is public.
- **A conversion script on every BigBlueButton host.** bbb-web gets `COLLABORA_URL=https://collabora.<domain>/cool`.
  Before the image's entry point starts, it writes our script (`OFFICE_CONVERT` in `cdk/lib/bbb-slot-generation.ts`)
  over the image's `/usr/share/bbb-libreoffice-conversion/convert.sh`. bbb-web runs that path because the image's
  `bigbluebutton.properties` names it (`presOfficeConversionExec`). When the script cannot be written, bbb-web's
  container stops (`set -e`) instead of starting with the image's script.

The image's script calls curl with `-k` and accepts any certificate. Ours goes over HTTPS only and checks the
certificate. It writes the PDF only from a complete answer with status 200. Any other status, a cut transfer or a
timeout leaves no file.

The switch reaches the hosts' task definitions, so the generation hash covers it (`generations.lock.json`, variant
`collabora on`). Turning it on or off on a stage that runs hosts restarts their tasks and ends the meetings on them.
Do it like a generation change ([Operations](operations.md#runbook)).

Collabora accepts a conversion only from its `net.post_allow` addresses: by default 10.0.0.0/8, 172.16.0.0/12,
192.168.0.0/16 and loopback. Collabora refuses a `vpcCidr` outside those ranges. The prices of the tasks, their IPv4
addresses and the load balancer are in [costs.md](costs.md).

**Licence and terms of use.** Collabora Online's sources are under the Mozilla Public License 2.0 (MPL-2.0). The image
`collabora/code` is CODE, the Collabora Online Development Edition.

- Collabora says on its own pages that CODE is meant for testing, home use and small teams and is not recommended for
  production ([CODE](https://www.collaboraonline.com/code/), read 2026-12-02;
  [Introducing CODE 26.04](https://forum.collaboraonline.com/t/introducing-code-26-04/4728)).
- A Collabora developer wrote on 2025-09-23 that using CODE needs no payment and that Collabora recommends its
  supported Collabora Online for production
  ([forum](https://forum.collaboraonline.com/t/questions-about-using-collabora-code-in-production-licensing-branding-nextcloud/4033)).
- In 2021 Collabora wrote that the CODE binaries are not meant as a free production alternative for enterprises. It
  also wrote that their licensing for the binaries had not been reviewed, and that the trademark and the theming are
  proprietary ([forum](https://forum.collaboraonline.com/t/code-binary-license/179/3)).

No formal licence for the binaries was found. So no licence we found forbids production use of this image, but its
terms are unclear and Collabora advises against it. For a customer-facing stage, use Collabora Online with a
subscription or an image you build from the MPL-2.0 sources, and check the terms with Collabora first. The switch
stays off by default.

## Coming from the original sample

The original [aws-samples/aws-scalable-big-blue-button-example](https://github.com/aws-samples/aws-scalable-big-blue-button-example)
deployed nested CloudFormation templates with shell scripts. The tag `v7.0.0-rc.5` keeps that version with its own
README (`git checkout v7.0.0-rc.5`). A stack deployed from it is removed with that tag's `destroy.sh`. The CDK app and
the Terraform form do not take such a stack over. This is what does the work of the old scripts now:

| Old script | Now |
| --- | --- |
| `setup.sh` (stacks, upload of templates and scripts, image mirror, Greenlight administrator) | `cdk deploy` or `terraform apply`. The images come through an Amazon ECR pull-through cache, or directly from Docker Hub by digest without a token. The deploy helpers create the Greenlight administrator, the SES SMTP password and the database users ([Deploy helpers](#deploy-helpers)). |
| `destroy.sh` | `cdk destroy` or the Terraform teardown ([deploy-cdk.md](deploy-cdk.md), [deploy-terraform.md](deploy-terraform.md#teardown)). |
| `scripts/bbb-bootstrap.sh`, `scripts/scalelite-config.yml`, `scripts/bbb-cwagent-config.json` | The host boots the ECS-optimized Amazon Linux 2023 AMI with the cloud-config and host files of [assets/bbb-host/](../assets/bbb-host). Logs go through the `awslogs` driver and Container Insights. |
| `scripts/route53-handler.*` | No record per host: one wildcard name `*.bbb.<domain>` at the load balancers. Each slot has a fixed name `gN-k.bbb.<domain>`. |
| `scripts/scalelite-handler.*` | The scaler registers each host in Scalelite and enables, cordons or disables it ([operations.md, Scaler](operations.md#scaler)). |
| `scalelite_mgmt.sh -m debug` | ECS Exec with `debugAccess: true` ([operations.md, Runbook](operations.md#runbook)). |
| `scalelite_mgmt.sh -m delete` and `-m prune` | No replacement. The scaler never deletes a server from Scalelite. |
