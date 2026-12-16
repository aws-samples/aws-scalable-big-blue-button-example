# Scalable BigBlueButton on AWS

This repository deploys a video-conference service for external users into your own AWS account. BigBlueButton
hosts the meetings, Scalelite spreads them over the BigBlueButton hosts, and Greenlight is the web front end where
users sign in, create rooms and find their recordings. A scaler starts and stops BigBlueButton hosts with the load
and never ends a running meeting to do so.

The deployment comes in two forms with one architecture and one configuration file: an AWS CDK app in TypeScript
(the reference) and a Terraform configuration that follows it.

This repository is a sample for testing and learning, not a production-ready product. It costs money in your
account and is not covered by the AWS Free Tier. If you deploy it, you are responsible for its review, testing,
security, operation, costs and compliance before you let users in.

![Overview: browsers reach Greenlight, Scalelite and the BigBlueButton hosts through the public load balancer; media goes to the hosts over UDP or through TURN; the data stores sit in isolated subnets](documentation/diagrams/overview.svg)

The diagram's draw.io file is [documentation/diagrams/overview.drawio](documentation/diagrams/overview.drawio).

## Who it is for

Teams that run online classes, trainings or meetings for participants outside their own network: schools,
universities, public bodies, companies. Participants join with a web browser from any network. The operator needs
working knowledge of AWS, Route 53, and either the AWS CDK or Terraform.

## What it deploys

One stage runs in one AWS account, in eu-central-1, in one VPC over two Availability Zones, without a NAT gateway.

- An internet-facing Application Load Balancer ends TLS for `conference.<domain>` (Greenlight), `scalelite.<domain>`
  (Scalelite) and `*.bbb.<domain>` (the BigBlueButton hosts). Greenlight and Scalelite run as Amazon ECS tasks on
  AWS Fargate.
- Each BigBlueButton host is an Amazon EC2 instance in the same ECS cluster with a fixed name `gN-k.bbb.<domain>`.
  Audio and video go to the host's public IPv4 address over UDP. For participants whose network blocks UDP, coturn
  on hosts of its own relays the media behind a Network Load Balancer.
- Amazon Aurora PostgreSQL Serverless v2, Amazon ElastiCache for Valkey and Amazon EFS hold the data, encrypted with
  one AWS KMS key per stage.
- AWS Lambda functions scale the BigBlueButton hosts every minute and delete recordings after their retention period.
  28 CloudWatch alarms (example stage; 27 without a `maintenance` block) mail the operator through Amazon SNS.
- Greenlight sends mail through Amazon SES.

The deployment fetches BigBlueButton, Greenlight, Scalelite and coturn from their own release sources at deploy
time, as container images pinned by digest in [images.lock.json](images.lock.json). This repository contains no code
of these projects; it only configures them. [documentation/architecture.md](documentation/architecture.md) describes
every part.

## CDK or Terraform

Both forms deploy the same resources from the same `config/<stage>.json`, the same Lambda code
([automation/](automation)) and the same host files ([assets/](assets)). A CI job compares the two.

- The [AWS CDK app](cdk/README.md) is the reference: every change lands there first. Pick it unless your team already
  runs Terraform.
- The [Terraform configuration](terraform/README.md) has one module per CDK stack and one state per stage.

Do not deploy both forms for the same stage: they create the same names in the same hosted zone.

## Before you start

- An AWS account and a role that may create every resource of the stage (in practice an administrator role).
- A public Route 53 hosted zone for your domain, delegated from its parent zone.
- Node.js 24 and npm; for the Terraform form also Terraform 1.17 (1.17.2 or a later 1.17 release).
- A Lambda concurrency limit high enough: the stage reserves 15 concurrent executions (22 with `recording.offHost`),
  and Lambda keeps 100 of the account limit unreserved, so the account limit must be at least 115 (122 with
  `recording.offHost`).
- Enough EC2 vCPU and security group rule quota, Amazon SES out of its sandbox for real users, and optionally a
  Docker Hub token. [documentation/configuration.md, Before you deploy](documentation/configuration.md#before-you-deploy)
  lists each item with the command that reads it.

## Quick start with the CDK

From the repository root:

```
cp config/example.json config/<stage>.json
cd automation && npm ci && npm run build && cd ..
cd cdk
npm ci
npx cdk bootstrap aws://<account>/eu-central-1
npx cdk deploy --all -c config=<stage>
```

Edit `config/<stage>.json` before the deploy: at least `account`, `domain`, `hostedZoneId`, `adminEmail`,
`alertEmail`, `allowedIngressCidrs` and `tags.owner` ([documentation/configuration.md](documentation/configuration.md)).
Then open `https://conference.<domain>/` and sign in as `adminEmail`. The first password is in the Frontend stack's
secret `GreenlightAdmin...` (key `password`); change it after the first sign-in. The checks after a deploy are in
[documentation/deploy-cdk.md](documentation/deploy-cdk.md).

## Quick start with Terraform

From the repository root, after the same configuration step. `<role>` is the IAM role that runs Terraform; the state
bucket admits only that role. Keep plan files outside the repository: they hold account details in clear text.

```
cp config/example.json config/<stage>.json
cd automation && npm ci && npm run build && cd ..
terraform -chdir=terraform/bootstrap init -input=false
terraform -chdir=terraform/bootstrap apply -input=false -var config=<stage> -var deploy_role_arn=arn:aws:iam::<account>:role/<role>
terraform -chdir=terraform/bootstrap output -raw backend_config > config/<stage>.s3.tfbackend
terraform -chdir=terraform init -input=false -lockfile=readonly -backend-config=../config/<stage>.s3.tfbackend
terraform -chdir=terraform plan -input=false -var config=<stage> -out=<dir outside the repository>/<stage>.tfplan
terraform -chdir=terraform apply -input=false <dir outside the repository>/<stage>.tfplan
```

The Greenlight administrator's first password is in the secret `bbb-<stage>-greenlight-admin-...`.
[documentation/deploy-terraform.md](documentation/deploy-terraform.md) explains each step, and
[terraform/PROOF-RUN.md](terraform/PROOF-RUN.md) is the step-by-step recipe with its checks.

## Tear down

A teardown deletes the stage, and with `retainData: false` all its data: the database without a final snapshot, the
recordings, the secrets. With `retainData: true` the load balancers have deletion protection, so a teardown stops on
purpose.

- CDK, from `cdk/`: `npx cdk destroy --all -c config=<stage>`
  ([documentation/deploy-cdk.md](documentation/deploy-cdk.md#tear-down)).
- Terraform: a targeted apply that confirms the teardown to the generation guard, then `terraform destroy`
  ([terraform/README.md, Teardown](terraform/README.md#teardown)).

## Costs

All figures are in USD at the eu-central-1 list prices, without tax, and none was read from a bill. The example stage
costs about 720 USD a month while nobody is connected (`bbb.minHosts` 1, one warm pool slot, two TURN hosts, Aurora at
its minimum, Valkey in two zones), before any data transfer:

| Item | USD per month |
| --- | --- |
| BigBlueButton host c6a.2xlarge with its 130 GiB volume | 267.30 |
| Fargate: Greenlight and the four Scalelite tasks (3 vCPU, 6 GB) | 124.35 |
| Aurora Serverless v2, writer and reader at 0.5 ACU (price estimated) | 102.20 |
| Three load balancers: public ALB, internal ALB, TURN NLB | 59.13 |
| 12 public IPv4 addresses (tasks, host, TURN hosts, load balancer nodes) | 43.80 |
| Container Insights, about 100 metrics (estimate) | 30.00 |
| Valkey, two cache.t4g.micro nodes | 21.02 |
| Two TURN hosts t3a.small with their volumes (price estimated) | 37.26 |
| Warm pool slot: a stopped 130 GiB volume | 12.38 |
| 28 alarms (32 alarm metrics at 0.10) and the dashboard `bbb-<stage>` (3.00) | 6.20 |
| Secrets, key, metrics, private zones, logs, Lambda and the rest | about 19 |

Each further running BigBlueButton host adds 0.3492 USD per hour. Data to the internet grows with the participants
and is the largest item of a busy stage. [documentation/costs.md](documentation/costs.md) has these and the optional
parts.

## Security model

Only the load balancers, the media ports of the hosts and TURN are open to the internet, and only from the networks
in `allowedIngressCidrs`. TLS is required on every public endpoint and to the data stores, one KMS key per stage
encrypts the data, and every secret stays in AWS Secrets Manager.
[documentation/security.md](documentation/security.md) describes the controls, what the services log and the
residual risks. To report a security issue, read [SECURITY.md](SECURITY.md).

## Documentation

| Topic | File |
| --- | --- |
| Architecture, stacks and components | [documentation/architecture.md](documentation/architecture.md) |
| Configuration file, prerequisites and account limits | [documentation/configuration.md](documentation/configuration.md) |
| Deploy, check and tear down with the CDK | [documentation/deploy-cdk.md](documentation/deploy-cdk.md) |
| Deploy, check and tear down with Terraform | [documentation/deploy-terraform.md](documentation/deploy-terraform.md) |
| Operations: scaler, slots and generations, warm pool, version change, runbook | [documentation/operations.md](documentation/operations.md) |
| Recordings and their retention | [documentation/recordings.md](documentation/recordings.md) |
| TURN | [documentation/turn.md](documentation/turn.md) |
| Security and privacy | [documentation/security.md](documentation/security.md) |
| Testing and the acceptance suite | [documentation/testing.md](documentation/testing.md) |
| Troubleshooting | [documentation/troubleshooting.md](documentation/troubleshooting.md) |
| Known limits | [documentation/known-limits.md](documentation/known-limits.md) |
| Costs | [documentation/costs.md](documentation/costs.md) |
| Platform eks (preview) | [documentation/platform-eks.md](documentation/platform-eks.md) |
| Contributing and public release | [CONTRIBUTING.md](CONTRIBUTING.md), [documentation/contributing.md](documentation/contributing.md) |
| Code of conduct | [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |

## History

This repository revives [aws-samples/aws-scalable-big-blue-button-example](https://github.com/aws-samples/aws-scalable-big-blue-button-example),
whose last release is 6.0.0. Releases 7.0.0-rc.1 to 7.0.0-rc.5 kept its nested CloudFormation templates and shell
scripts; the tag `v7.0.0-rc.5` keeps that line. Each release is a git tag under
[Semantic Versioning](https://semver.org/), and [CHANGELOG.md](CHANGELOG.md) lists the changes. Deploy from a tag,
not from `main`, if you do not want to pick up large changes to your infrastructure by accident.

## Licence

This repository is licensed under the MIT No Attribution licence (MIT-0). See [LICENSE](LICENSE); LICENSE.md holds
the same text. [NOTICE](NOTICE) names the software the deployment installs and its licences.

The deployment installs open-source software with other licences into your AWS account at deploy time. This
repository contains none of their code.

- BigBlueButton: [GNU Lesser General Public License v3.0](https://github.com/bigbluebutton/bigbluebutton/blob/v4.0.x-release/LICENSE) (LGPL-3.0)
- Greenlight: [GNU Lesser General Public License v3.0](https://github.com/bigbluebutton/greenlight/blob/release-3.9.1/LICENSE) (LGPL-3.0)
- Scalelite: [GNU Affero General Public License v3.0](https://github.com/blindsidenetworks/scalelite/blob/v1.8.7/LICENSE) (AGPL-3.0)
- coturn: [New BSD License](https://github.com/coturn/coturn/blob/HEAD/LICENSE)
- Valkey, the message bus on each BigBlueButton host: [BSD 3-Clause License](https://github.com/valkey-io/valkey/blob/8.1.12/COPYING) (BSD-3-Clause)
- Collabora Online, only with `collabora.enabled`: sources under the [Mozilla Public License 2.0](https://github.com/CollaboraOnline/online/blob/master/COPYING) (MPL-2.0).
  The image is CODE, the Development Edition. Collabora does not recommend CODE for production, and we found no formal
  licence for its binaries; for a customer-facing stage read
  [documentation/architecture.md, Office files](documentation/architecture.md#office-files) first.

Running this deployment installs software licensed under the [AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html)
(Scalelite) in your account.
