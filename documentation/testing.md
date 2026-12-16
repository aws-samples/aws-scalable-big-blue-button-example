# Testing

Two kinds of checks exist: the offline checks, which need no AWS account and run in CI on every push, and the
acceptance suite, which checks a deployed stage from your machine.

## Offline checks in CI

GitLab CI runs these jobs on every push and merge request ([.gitlab-ci.yml](../.gitlab-ci.yml)). None needs an AWS
account or credentials.

| Job | What it checks |
| --- | --- |
| `secrets` | checkov's secrets scan of the whole repository |
| `automation` | type check, unit tests with coverage floors, and build of the Lambda zip in [automation/](../automation) |
| `acceptance` | type check and unit tests of the acceptance suite in [acceptance/](../acceptance) (no browser, no stage) |
| `cdk` | type check, unit tests, synth of the CDK app with `config/example.json`, and synth of the load generator with `acceptance/config/example.json` |
| `templates` | cfn-lint and checkov on the synthesized templates of the product and the load generator |
| `licence` | no upstream code in the repository, every image pinned by digest; the tests of [tools/](../tools) |
| `cloud-config` | every host's cloud-config against cloud-init's own schema in Amazon Linux 2023 |
| `terraform` | fmt, validate, `terraform test` with a mock provider, tflint, checkov, and the configuration parity with the CDK app |
| `parity` | the Terraform modules and the synthesized CDK templates describe the same resources |

To run them locally, use the commands in [cdk/README.md, Checks](../cdk/README.md#checks-no-aws-account-needed) and
[terraform/README.md, Checks](../terraform/README.md#checks-no-aws-account-needed). The acceptance suite's own tests:

```
cd acceptance && npm ci && npm run typecheck && npm test
```

What the checks hold:

- **cdk-nag** (`AwsSolutionsChecks`) runs as a validation plugin and stops the synth on any rule violation that is
  not acknowledged with a reason.
- **checkov** must exit 0 on the templates, the Terraform code and the secrets scan. Exit 0 still allows accepted
  checks: each carries an inline skip with its reason (`checkovSkip` in `cdk/lib/checks.ts` for the CDK app, a
  `#checkov:skip=<id>:<reason>` line in a Terraform resource), and checkov prints their number as `Skipped checks:`.
- **The generation freeze.** `cdk/test/generation-freeze.test.ts` fails when a deployed generation's task definitions
  or services would change, because that would end the meetings on its hosts
  ([architecture.md, BigBlueButton hosts](architecture.md#bigbluebutton-hosts)).
- **The licence check** (`node tools/licence-check.mjs --require-upstream`) fetches the pinned upstream states with git
  into a temporary directory outside the repository and fails when the repository holds upstream code.
- **Parity.** `node tools/config-parity.mjs` runs every file of `config/` through the CDK loader and through
  `terraform console` and fails unless both accept and refuse the same files with the same problems.
  `node tools/parity-check.mjs` reduces the synthesized templates and the planned Terraform resources to the same facts
  and fails on any difference that its `KNOWN` table does not list with a reason
  ([deploy-terraform.md, Where Terraform differs from the CDK app](deploy-terraform.md#where-terraform-differs-from-the-cdk-app)).
- **Documentation numbers.** `cdk/test/scaler.test.ts` compares the alarm table, the alarm count and the reserved
  Lambda concurrency in [cdk/README.md](../cdk/README.md) and [README.md](../README.md) with the synthesized stacks.

## The acceptance suite on a deployed stage

[acceptance/](../acceptance/README.md) runs from your machine against a deployed stage, in tiers:

- `smoke`: reachability and TLS, Greenlight sign-in and a room;
- `full`: a meeting with a moderator and a guest in a browser (audio, camera, chat, screen sharing, presentation,
  whiteboard, poll, shared notes, breakout rooms, recordings, a forced relay through TURN) and the alarms;
- `load`: many bots at once, from a load generator on Fargate.

It writes `report.json`, `report.md` and `report.html` with pass or fail per check. From `acceptance/`, with a target
file `acceptance/config/<target>.json`:

```
node src/cli.ts --target <target> --tier smoke --out <dir>
```

The `load` tier needs the load generator, an extra deployment of the CDK app that `cdk deploy --all` never contains
([cdk/README.md, Load test](../cdk/README.md#load-test)). [acceptance/README.md](../acceptance/README.md) describes the
target file, every check and the distributed run.

## Proof runs

Each form has been deployed, checked and torn down in a test account in eu-central-1.

The file [deploy-terraform.md, Proof evidence](deploy-terraform.md#proof-evidence) says what the proof runs showed and what
stays unshown. [terraform/PROOF-RUN.md](../terraform/PROOF-RUN.md) is the recipe of a proof run, and
[CHANGELOG.md](../CHANGELOG.md) has the results of every release.
