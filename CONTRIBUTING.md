# Contributing

Thank you for helping with this sample. Bug reports, fixes and documentation changes are welcome.

## Before you change anything

Please open an issue first for a larger change, so that we can agree on the approach. Upstream code of
BigBlueButton, Greenlight or Scalelite never goes into this repository. The deployment fetches their releases and
only configures them (see [NOTICE](NOTICE)). Never commit credentials, account numbers or the configuration of a
real stage. `config/<stage>.json` and `sandbox.env` are git-ignored for that reason.

## Build and test

You need Git, Node.js 24 and npm. The automation tests also need Ruby and OpenSSL on the path. They run the
Greenlight setup code under `ruby` and make test certificates with `openssl`. The Terraform checks need Terraform
1.17.2 or a later 1.17 release on the path.

The checks run on Linux, as in CI. Other operating systems are untested. The CDK tests call `sh`, `bash`,
`sha256sum` and `base64` from `/usr/bin` and `/bin`.

No check needs an AWS account or credentials. Many of the commands below download from the internet, for example
packages, Terraform providers and upstream files. From the repository root:

```
cd automation && npm ci && npm run typecheck && npm test && npm run build && cd ..
cd cdk && npm ci && npx tsc --noEmit && npx jest --ci && npx cdk synth -c config=example --quiet && cd ..
cd acceptance && npm ci && npm run typecheck && npm test && cd ..
node --test 'tools/test/*.test.mjs'
node tools/licence-check.mjs
```

For the Terraform form, after the automation build:

```
terraform -chdir=terraform fmt -check -recursive
terraform -chdir=terraform init -backend=false -input=false -lockfile=readonly
terraform -chdir=terraform validate
terraform -chdir=terraform test
```

The full list of checks is in [cdk/README.md, Checks](cdk/README.md#checks-no-aws-account-needed) and
[terraform/README.md, Checks](terraform/README.md#checks-no-aws-account-needed). It adds cfn-lint, checkov,
tflint, the cloud-config check and the parity checks. A change to the CDK app that changes a resource needs the
same change in the Terraform form. `node tools/parity-check.mjs` compares the two.

## How a change lands

1. Fork the repository and make your change on a branch of your own, from the latest `main`.
2. Keep the change small and focused on one thing. Add or update a test for new behaviour.
3. Run the checks above and make sure they pass.
4. Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md).
5. Open a pull request against `main` and describe what it changes and why.

A maintainer reviews the change. It lands on `main` only after the review and with all checks green.

## Security issues

Do not report a security issue in a public issue. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Licence

By contributing, you agree that your contributions are licensed under the MIT No Attribution licence of this
repository ([LICENSE](LICENSE)).
