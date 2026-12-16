# Contributing

[CONTRIBUTING.md](../CONTRIBUTING.md) says how a change lands: the tools you need, the checks to run and the review.
This file adds the rules of the code base that a change has to keep, and how a public copy of the repository is made.

## Rules a change keeps

- **No upstream code.** The deployment fetches BigBlueButton, Greenlight, Scalelite and coturn at deploy time and only
  configures them. `node tools/licence-check.mjs` fails when upstream files appear in the repository.
- **Images by digest.** Every image is pinned in [images.lock.json](../images.lock.json) (schema
  [images.lock.schema.json](../images.lock.schema.json)): the images of the slot hosts as one named set per
  BigBlueButton version (`hostImageSets`), the others under `images`. Each generation of
  [generations.lock.json](../generations.lock.json) names its set.
- **A deployed generation never changes.** A change to its task definitions or services would end the meetings on its
  hosts; `cdk/test/generation-freeze.test.ts` fails on it. A change is a new generation
  ([operations.md, Changing the BigBlueButton version](operations.md#changing-the-bigbluebutton-version)).
- **Both forms together.** The CDK app is the reference. A change that changes a resource lands in the CDK app and the
  same change in the Terraform module of that stack; `node tools/parity-check.mjs` compares them, and a difference
  that has to stay goes into its `KNOWN` table with the reason. A configuration rule goes into `cdk/lib/config.ts`
  and `terraform/modules/config` together; `node tools/config-parity.mjs` compares them.
- **No shell and no Python script.** The checks are Node scripts in [tools/](../tools); `git ls-files '*.sh' '*.py'`
  prints nothing.
- **An accepted check carries its reason.** A cdk-nag rule or checkov check that is accepted for a resource gets an
  inline skip with its reason ([testing.md](testing.md)). Never turn a check off.
- **Host files reach only new hosts.** cloud-init writes the files of [assets/bbb-host/](../assets/bbb-host) at an
  instance's first boot. A change there says in the changelog that running hosts and warm pool instances must be
  replaced ([operations.md, Runbook](operations.md#runbook)).
- **Numbers in the documentation.** `cdk/test/scaler.test.ts` compares the alarm table and the reserved Lambda
  concurrency in [cdk/README.md](../cdk/README.md) and [README.md](../README.md) with the synth. A change that adds an
  alarm or a function updates those passages in the same commit. Versions are not written into the documentation;
  point to the lock file or the source file that holds them.

## Public release

A public copy of this repository is built with [tools/public-export.mjs](../tools/public-export.mjs):

```bash
node tools/public-export.mjs --ref <tag> --out <new directory outside the repository> --init-repo
```

The tool copies the files git tracks at the tag and leaves out the internal paths listed with their reasons in
`EXCLUDED` at the top of the tool. It refuses a tree path with an empty, `.`, `..` or `.git` segment, or one that
occurs twice, before it writes anything, and it never writes a file over an entry it already wrote, so no file lands
outside the new directory, also not through a symlink of the copy.

Then it scans the copy for these:

- private keys, AWS access key ids and token prefixes;
- account numbers and hosted zone ids that are not placeholders;
- the names and addresses of the authors;
- symlinks that point outside the copy;
- the values of the git-ignored `sandbox.env` and `config/sandbox.json`;
- internal hosts and internal tool names.

A bare AWS secret access key or a password is caught only as one of those stage-file values. Any hit makes it exit 1, and it prints the file
and line of each hit, never the text. It also checks that README.md names LGPL-3.0 and AGPL-3.0, that LICENSE.md is
unchanged, that no shell or Python script is tracked, and that every relative link reaches an exported file.

With `--init-repo`, no hit and no failed check, it creates a git repository in the new directory with one commit by
`Project Maintainers <noreply@example.invalid>` and no remote. It pushes nothing and makes no network call. The tool
and its test hold the internal host and tool names as search patterns, so the internal-name patterns skip those two
files. The publication review decides whether they go public.

Publication needs the formal security review of the content first. Only the reviewed tree is published.
