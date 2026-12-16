# Terraform configuration

The Terraform form of the deployment. It follows the CDK app in [../cdk/](../cdk/README.md), which is the reference:
each module here follows one CDK stack, and both read the same `config/<stage>.json`, deploy the same Lambda zip from
`../automation/` and the same host files from `../assets/`. This file holds the commands of the Terraform form; the
explanation of each step and the differences from the CDK app are in
[../documentation/deploy-terraform.md](../documentation/deploy-terraform.md), and [PROOF-RUN.md](PROOF-RUN.md) is the
step-by-step recipe of a proof run.

## Contents

1. [Layout](#layout)
2. [Deploy](#deploy)
3. [Teardown](#teardown)
4. [Checks (no AWS account needed)](#checks-no-aws-account-needed)
5. [Where the other sections went](#where-the-other-sections-went)

## Layout

- `terraform/` is the root module: one state per stage, in an S3 bucket of the stage. It calls `modules/config`, then
  `network`, `data`, `registry`, `cluster`, `frontend`, `media` and `scaler`, in the order of the CDK stacks.
- `terraform/bootstrap/` creates the state bucket of a stage, once, with a local state of its own.
- `terraform/tests/` and `terraform/bootstrap/tests/` hold the `terraform test` files; they run with a mock AWS
  provider and make no AWS call.
- The Terraform and provider versions are pinned in `versions.tf` and the committed `.terraform.lock.hcl` files.
  OpenTofu is not supported.

Variables of the root module:

- `config`: the stage name, required.
- `teardown_until`: only for the [Teardown](#teardown).
- `eks_preview`: the preview of platform eks, default `false`. With `true`, a configuration with platform eks is
  planned with its Network, Data, Registry, Cluster, Frontend, Media and Scaler layers. It has no effect with platform
  ecs ([../documentation/platform-eks.md](../documentation/platform-eks.md)).
- `config_dir` and `generations_lock`: for the tests only.

## Deploy

From the repository root, after the automation build (`cd automation && npm ci && npm run build`). The plan fetches
one Scalelite file from GitHub and stops unless its SHA-256 matches `images.lock.json`.

State bucket, once per stage. `<role>` is the IAM role that runs Terraform for this stage; the bucket policy admits no
other principal.

```
terraform -chdir=terraform/bootstrap init -input=false
terraform -chdir=terraform/bootstrap apply -input=false -var config=<stage> -var deploy_role_arn=arn:aws:iam::<account>:role/<role>
terraform -chdir=terraform/bootstrap output -raw backend_config > config/<stage>.s3.tfbackend
```

Init, plan and apply. Keep plan files outside the repository: a plan, `terraform show` and the state hold account
details and endpoints in clear text (no secret value).

```
terraform -chdir=terraform init -input=false -lockfile=readonly -backend-config=../config/<stage>.s3.tfbackend
terraform -chdir=terraform plan -input=false -var config=<stage> -out=<dir>/<stage>.tfplan
terraform -chdir=terraform apply -input=false <dir>/<stage>.tfplan
```

A second plan after the apply must be empty
([../documentation/deploy-terraform.md, Deploy](../documentation/deploy-terraform.md#deploy)).

## Teardown

Terraform passes the generation guard no stack, so the guard cannot tell a teardown of the whole stage from the
removal of a generation and refuses both while a slot runs. First write a teardown time into the guard's input
(`teardown_until`, a time in UTC at most 24 hours ahead), then destroy:

```
terraform -chdir=terraform apply -var config=<stage> -var teardown_until=<YYYY-MM-DDThh:mm:ssZ> -target=module.media.aws_lambda_invocation.guard
terraform -chdir=terraform destroy -var config=<stage>
```

The targeted apply must plan exactly 1 change for the guard and 1 per BigBlueButton slot (generations times
`bbb.maxHosts`), and nothing else; if it shows more, answer `no`. Why, what stays after the destroy, and how to remove
the state bucket: [../documentation/deploy-terraform.md, Teardown](../documentation/deploy-terraform.md#teardown) and
[PROOF-RUN.md, step 8](PROOF-RUN.md#8-remove-the-state-bucket-write-step-d3).

## Checks (no AWS account needed)

From the repository root, after the automation build. The CI job `terraform` runs the same with the Terraform, tflint
and tflint-ruleset-aws versions it pins in [../.gitlab-ci.yml](../.gitlab-ci.yml), each checked against its SHA-256.

```
terraform -chdir=terraform fmt -check -recursive
terraform -chdir=terraform init -backend=false -input=false -lockfile=readonly
terraform -chdir=terraform validate
terraform -chdir=terraform/bootstrap init -backend=false -input=false -lockfile=readonly
terraform -chdir=terraform/bootstrap validate
terraform -chdir=terraform test
terraform -chdir=terraform/bootstrap test
tflint --chdir=terraform --recursive --config="$PWD/terraform/.tflint.hcl"
checkov -d terraform --framework terraform --compact --quiet
npm --prefix cdk ci
node tools/config-parity.mjs
```

`init -backend=false` downloads only the providers of the committed lock files and touches no backend. `terraform
test` runs every plan under a mock provider. `config-parity` runs the files of `config/` through the CDK loader and
through `terraform console` and fails unless both accept and refuse the same files with the same problems.

The layer parity (CI job `parity`) needs the CDK synth first (`cd cdk && npx cdk synth -c config=example --quiet`):

```
node tools/parity-check.mjs
```

It works on a copy of `terraform/`: `terraform test` with the mock provider, and a plan with the real provider, fixed
invalid keys and every endpoint at 127.0.0.1:9, which fails on any AWS call.

## Where the other sections went

Alarm texts and code comments name sections of this file that now live elsewhere. This table maps each name to its
place.

| Section | Now in |
| --- | --- |
| Before a plan | [documentation/deploy-terraform.md](../documentation/deploy-terraform.md#before-a-plan) |
| Deploy | [documentation/deploy-terraform.md](../documentation/deploy-terraform.md#deploy) |
| Teardown | [documentation/deploy-terraform.md](../documentation/deploy-terraform.md#teardown) |
| Where Terraform differs from the CDK app | [documentation/deploy-terraform.md](../documentation/deploy-terraform.md#where-terraform-differs-from-the-cdk-app) |
| Guard order | [documentation/deploy-terraform.md](../documentation/deploy-terraform.md#where-terraform-differs-from-the-cdk-app) |
| Platform eks preview | [documentation/platform-eks.md](../documentation/platform-eks.md) |
| Proof evidence | [documentation/deploy-terraform.md](../documentation/deploy-terraform.md#proof-evidence) |
| Troubleshooting | [documentation/troubleshooting.md](../documentation/troubleshooting.md#terraform-form) |
