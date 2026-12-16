# Deploy with Terraform

This file explains how to deploy one stage with the Terraform form: the state bucket, plan and apply, the teardown,
and where the Terraform form differs from the CDK app. Write `config/<stage>.json` first
([configuration.md](configuration.md)) and read its [Before you deploy](configuration.md#before-you-deploy) list.
[terraform/README.md](../terraform/README.md) has the commands alone, and
[terraform/PROOF-RUN.md](../terraform/PROOF-RUN.md) is the step-by-step recipe of a proof run with its checks.

The root module `terraform/` first calls `terraform/modules/config`, which reads and checks the configuration with the
same rules as the CDK app. Then it calls one module per CDK stack, in the same order: `network`, `data`, `registry`,
`cluster`, `frontend`, `media` and `scaler`. Never run `plan` or `apply` against an account you have not chosen for a
stage.

## Before a plan

- Build `automation/`: `cd automation && npm ci && npm run build`. The deploy helpers, the generation guard and the
  scaler run from `automation/dist/automation.zip`, the same file the CDK app deploys. Validate and plan read its hash
  and check every function's environment against `automation/dist/environment.json`.
- The plan needs network access to `raw.githubusercontent.com`. It fetches Scalelite's `scalelite_post_publish.rb` and
  stops unless the file has the SHA-256 that `images.lock.json` pins. This is no AWS call.
- The helper `default-presentation`, a Lambda function in the account, fetches BigBlueButton's `default.pdf` at the
  first apply of a stage and when its pin changes
  ([architecture.md, The stage's copy of default.pdf](architecture.md#the-stages-copy-of-defaultpdf)).
- You need AWS credentials for the account of the configuration. The provider refuses a session of any other account
  (`allowed_account_ids`), and the region comes from the configuration.
- The items of [Before you deploy](configuration.md#before-you-deploy) apply to this form as well. Only the CDK
  bootstrap is not needed.
- Without `dockerHubCredentialArn`, plan and apply print a warning (the check `docker_hub_direct`), and the tasks pull
  the Docker Hub images anonymously.

## Deploy

**State bucket, once per stage.** `<role>` is the IAM role that runs Terraform for this stage. The bucket policy admits
no other principal.

```
terraform -chdir=terraform/bootstrap init -input=false
terraform -chdir=terraform/bootstrap apply -input=false -var config=<stage> -var deploy_role_arn=arn:aws:iam::<account>:role/<role>
terraform -chdir=terraform/bootstrap output -raw backend_config > config/<stage>.s3.tfbackend
```

The bootstrap creates 17 resources:

- a KMS key with rotation, and its alias
- the state bucket, with owner-enforced objects, all four Block Public Access settings, versioning, SSE-KMS with that
  key, expiry of old versions after 90 days and access logs into the log bucket
- a policy on the state bucket that denies plain HTTP and every principal but `deploy_role_arn`
- the log bucket with the same protections, encrypted with SSE-S3, which S3 access logs need

The bootstrap keeps its own state in `terraform/bootstrap/` (git-ignored). Keep it until you remove the bucket.
`config/<stage>.s3.tfbackend` is git-ignored and has the form of `config/example.s3.tfbackend.example`.

**Init, plan, apply**, from the repository root. Keep plan files outside the repository. A plan, `terraform show` and
the state hold account details and endpoints in clear text, though no secret value.

```
terraform -chdir=terraform init -input=false -lockfile=readonly -backend-config=../config/<stage>.s3.tfbackend
terraform -chdir=terraform plan -input=false -var config=<stage> -out=<dir>/<stage>.tfplan
terraform -chdir=terraform apply -input=false <dir>/<stage>.tfplan
```

S3 locks the state itself (`use_lockfile`), so there is no DynamoDB table. A first plan of an empty stage reads
nothing in AWS but the lock object. Each entry in `allowedIngressCidrs` adds 6 ingress rules with TURN hosts and 3
without. On platform ecs an apply of the test stage took about 28 minutes.

**When the account has VPC Block Public Access on** (`InternetGatewayBlockMode` `block-ingress` or
`block-bidirectional`), each of the stage's two public subnets needs an exclusion in mode `allow-bidirectional`.
Without them the stage reaches nothing through its internet gateway. Set `"vpcBlockPublicAccessExclusion": true` in
`config/<stage>.json`. The network module then creates both exclusions (`aws_vpc_block_public_access_exclusion.public`).
Everything in the public subnets waits for them, because the output `public_subnet_ids` of `terraform/modules/network`
depends on them, and each later module in `terraform/main.tf` has `depends_on` on `module.network`. A CDK teardown
deleted both exclusions (2 to 0). A Terraform destroy with the field has not run yet. That one apply then finishes the
whole stage is not measured yet. On a running stage, delete
exclusions made by hand on its public subnets before you turn the field on. The reason and who decides it are in
[deploy-cdk.md, Deploy](deploy-cdk.md#deploy).

After the apply:

1. Confirm the subscription mail SNS sends to `alertEmail`.
2. Run the plan again with `-detailed-exitcode`. Exit 0 means it is empty. Exit 2 means the plan still holds changes.
   Read its diff before you change anything else, because the teardown below relies on an empty plan.

   ```
   terraform -chdir=terraform plan -input=false -var config=<stage> -detailed-exitcode
   ```

3. Sign in at `https://conference.<domain>/` as `adminEmail`. The first password is in the secret
   `bbb-<stage>-greenlight-admin-...` (key `password`).

The later life of a stage (version changes, recordings, scaling by hand) is the same as with the CDK app, with
`terraform apply -var config=<stage>` in place of `cdk deploy` ([operations.md, Runbook](operations.md#runbook)).

A database password rotation (`aurora.passwordRotation`, the steps in
[operations.md, Database users](operations.md#database-users)) cuts new connections of Greenlight and Scalelite until
the apply has rolled out their new task definitions. That takes minutes, so rotate in a quiet hour.

**Platform eks preview.** A configuration with `platform: "eks"` is refused with `platform eks is not built yet`,
unless the plan sets `-var eks_preview=true`. With it, Terraform plans the seven layers of the preview, as
`cdk -c eksPreview=true` synthesizes them:

```
terraform -chdir=terraform plan -var config=<stage> -var eks_preview=true -out=$HOME/plans/<stage>.tfplan
```

With platform eks, `module.scaler` has no instance and `module.scaler_eks` takes its place, so plan, apply and destroy
need no `-target`. `recording.offHost` true is refused, because platform eks builds no recording worker. What the
preview builds, its limits and its teardown checks are in [platform-eks.md](platform-eks.md).

## Teardown

The generation guard keeps a deploy from deleting a BigBlueButton slot whose host may hold meetings. Terraform passes
the guard no stack. So on a delete the guard cannot tell a teardown of the whole stage from the removal of a
generation, and it refuses both while any slot runs. To tear a whole stage down, first write a teardown time into the
guard's input, then destroy. The variable `teardown_until` takes a time in UTC at most 24 hours ahead, in the form
`YYYY-MM-DDThh:mm:ssZ`:

```
terraform -chdir=terraform apply -var config=<stage> -var teardown_until=<YYYY-MM-DDThh:mm:ssZ> -target=module.media.aws_lambda_invocation.guard
terraform -chdir=terraform destroy -var config=<stage>
```

The targeted apply must plan exactly 1 change for the guard and 1 for the guard call of each slot, each input gaining
`TeardownUntil`. A stage has generations times `bbb.maxHosts` slots, so `config/example.json` plans 4 changes and two
such generations plan 7. The guard depends on the slot guard calls, so `-target` on the guard writes `TeardownUntil`
into them too. Without that, the destroy would stop at the first slot that runs.

`-target` also carries every pending change of the resources the guard depends on. So the count holds only after an
empty second plan ([Deploy](#deploy), step 2). If the targeted plan shows more, answer `no`, read the plan, and run the
second plan again. A targeted apply lists the destroys of resources that left the configuration, but it does not
carry them out. Clear them with an apply without `-target`.

Terraform calls the guard on a destroy with the input of the last apply. Until the teardown time has passed, the guard
lets the delete of running slots through and drops their termination hooks, so no host waits the hook's 3,600 s. The
Scaler goes first, because it depends on Media, so nothing starts a host again. The guard refuses a time that has
passed or lies more than 24 hours ahead already at the apply.

Without the targeted apply, or after its time, a destroy stops at the guard while a slot runs. The Scaler is gone by
then. Repeat the targeted apply with a new time, then the destroy. A later ordinary apply removes `TeardownUntil`
again. The time bound keeps a decision that was not carried out from letting a destroy through days later.

On platform eks the same two commands tear the stage down. There are no termination hooks to drop there.

On platform ecs the destroy of the test stage took about 34 minutes, and no host waited for its hook. On platform eks
the destroy of a stage with two slots took about 28 minutes for 420 resources.

The proof that the guard confirmed the teardown is in CloudTrail. Each slot group gets one `DeleteLifecycleHook` of
`bbb-drain` without an error code, made by the guard's role in the same minute as the guard's delete
([PROOF-RUN.md, step 6](../terraform/PROOF-RUN.md#6-teardown-write-steps-d1-and-d2)). The guard's own log line does not
survive, because the destroy deletes its log group seconds later.

What stays after the destroy:

- the ACM validation records (`lifecycle { destroy = false }`), as CloudFormation leaves them. The next deployment of
  the same names uses them again.
- the stage key, in `PendingDeletion` for 7 days
- the state bucket, until you remove it ([PROOF-RUN.md, step 8](../terraform/PROOF-RUN.md#8-remove-the-state-bucket-write-step-d3))

With `retainData` the load balancers' deletion protection stops the destroy, as in the CDK app.

On platform ecs the destroy deletes the Container Insights log group `/aws/ecs/containerinsights/bbb-<stage>/performance`
after the cluster and its namespace. ECS can still write once after the cluster is gone and then creates the group
again, outside the state. The next apply of the same stage would then fail with "already exists". Check after every
destroy, and delete the empty group before the next apply:

```
aws logs describe-log-groups --log-group-name-prefix /aws/ecs/containerinsights/bbb-<stage>/ --region eu-central-1
aws logs delete-log-group --log-group-name /aws/ecs/containerinsights/bbb-<stage>/performance --region eu-central-1
```

## Where Terraform differs from the CDK app

`node tools/parity-check.mjs` reduces the synthesized CDK templates and the planned Terraform resources to the same
facts. It fails on any difference that its `KNOWN` table does not list with a reason. The table lists these:

- **AMI.** Every launch template of this form, TURN's and each slot's, names
  `resolve:ssm:/aws/service/ecs/optimized-ami/...`, which EC2 resolves at each launch. The CDK app does the same for
  the slots. Only its TURN launch template keeps `{{resolve:ssm:...}}`, which CloudFormation resolves once per deploy.
  So the known difference is TURN's alone. A host that starts after a new ECS AMI is published gets it without a
  deploy, while every container image stays pinned by digest. A generation's hash in `generations.lock.json` does not
  cover the AMI.
- **Certificate validation.** The DNS validation records and the wait for the validation are resources of their own
  (`aws_route53_record`, `aws_acm_certificate_validation`). That holds for TURN, both Frontend certificates and, with
  `collabora.enabled`, the Collabora certificate. CloudFormation does both inside the certificate. The records have
  TTL 300 and stay in the zone on teardown, as CloudFormation leaves them. ACM asks for the same name and value for the
  same domain name in the same account. So `allow_overwrite` takes over a record of an earlier run or of a CDK
  deployment without a change. A record whose name changes (a new domain) stays behind. It is free and points only at
  ACM's validation domain.
- **Order.** `depends_on` names whole resources. Every helper function waits for all three helper policies, and
  Scalelite's nginx and Greenlight wait for all Scalelite services and listener rules of the Frontend. CloudFormation
  names the one each needs. On platform eks with a retiring generation, each generation's applier call waits for the
  Pod Identity associations and role policies of every generation, where CloudFormation waits for those of its own.
  This is only more waiting. Nothing starts earlier.
- **Guard order.** When an apply removes something the generation guard depends on, Terraform destroys it first and
  updates the guard afterwards. That holds for a generation that leaves the configuration and for the slots a lower
  `bbb.maxHosts` removes. The guard's update check would come too late. CloudFormation updates the guard first and
  deletes in its cleanup phase. This order was measured with Terraform 1.17.2 and provider 6.72.0 on the trace of
  `terraform test`.

  So on both platforms every slot has its own guard call, `aws_lambda_invocation.guard_slot`, with only that slot in
  its input. It depends on everything whose destroy would end a meeting of its slot or cut it off:

  - on platform ecs, the slot groups, termination hooks and daemon services, the generations' role policies and, with
    `recording.offHost`, their log metric filters
  - on platform eks, the applier calls
  - on both, the host rules, and through them the target groups

  Terraform therefore destroys the slot's call first. Its delete refuses while the slot runs. Because `depends_on`
  names whole resources, nothing of any leaving slot or generation goes then. The refused call stays in the state, so
  the next apply refuses again for that slot. `tools/guard-order.mjs` checks this order in every variant of the parity
  check.

  **The slot calls are deleted in parallel.** When one call refuses, the calls of other leaving slots may already have
  let their delete through. They are gone from the state, although their slots stay. The next apply has no guard call
  for them, so a slot that runs by then would lose its group, hook, service, host rules and target groups before the
  guard's update refuses. After a refused apply, first apply the previous `bbb` configuration again. It plans only the
  missing slot calls (`N to add`), and their create makes no AWS call. The next attempt then checks every leaving slot
  again ([troubleshooting.md, Terraform form](troubleshooting.md#terraform-form)). No code form closes this gap. A
  chain of the calls still lets the ones before the refusal go, and one call over several slots would also check the
  slots that stay.

  Because the guard depends on the slot calls, a `terraform destroy` without `teardown_until` stops before the first
  host rule goes. Two points stay open:

  - A state from a version without `guard_slot` gets the slot calls at its next apply. If that apply also removes a
    generation or lowers `bbb.maxHosts`, nothing guards the removal. Apply the new version with an unchanged `bbb`
    configuration first. On platform eks the earlier call per generation leaves the state without a call (a `removed`
    block with `destroy = false`).
  - The guard function has a reserved concurrency of 1, so a call made while another runs gets HTTP 429, which the
    provider repeats. Against a stand-in that answered one call at a time, all 16 slot calls of two generations of 8
    went through, the longest after 47 s. Not shown on a running stage with the real function.
- **SMTP secret.** CloudFormation writes a generated placeholder value into the SES SMTP secret. Terraform writes none,
  because a version Terraform wrote would come back over the helper's on a later apply. The SMTP key and password
  never reach the state, because the helper writes them into the secret.
- **Secret values and EFS settings as resources.** Terraform has resources of their own for a secret's value, the EFS
  backup policy and the EFS file system policy. In CloudFormation they are properties.
- **Generation guard without a stack.** As described under [Teardown](#teardown): there is no stack to read, so a
  delete needs `teardown_until`. The guard's role has no `cloudformation:DescribeStacks`.
- **Pull-through cache rules.** The provider has no argument for the upstream registry name, so that fact exists only
  on the CDK side.
- **Access policies of the cluster (platform eks).** An access entry and its access policy are one resource in
  CloudFormation and two in Terraform. So the applier's call waits for every access policy association and for the
  function's invoke settings. This is only more waiting.
- **The cluster's CA data (platform eks).** CloudFormation limits a stack export to 1024 characters, and the cluster's
  CA data is longer. The CDK app's Cluster layer therefore writes it into the SSM parameter
  `/bbb/<stage>/eks/certificate-authority`, which the other layers read. A Terraform module output has no such limit,
  so the modules pass the CA data on directly.

These further differences of implementation produce equal facts, and the parity check compares them as such:

- **Lifecycle hooks of the slot groups.** CloudFormation updates a group's `LifecycleHookSpecificationList` in place.
  The provider's `initial_lifecycle_hook` is read only when a group is created, and any change to it forces a new
  group. That would terminate its host and end the meetings on it. So each group keeps `initial_lifecycle_hook` for its
  creation and ignores later changes to it. The warm pool launches its first instance at once and needs the warm-up
  hook then. After creation the hooks are `aws_autoscaling_lifecycle_hook.slot` resources. `PutLifecycleHook` creates
  or updates, so the first apply puts the same hooks once more. A later change, such as a new heartbeat or a slot that
  becomes warm through `bbb.warmPool`, reaches the existing group in place. The slot guard calls depend on these hooks,
  so a slot's drain hook goes only after the guard let the slot's removal through.

  One gap stays. When a slot becomes warm on an existing group, its warm pool comes with the group's update, and its
  warm-up hook a moment later in the same apply. If the pool instance stopped before cloud-init had written its files,
  the slot never joins the cluster and is marked BROKEN after `startTimeoutMin`. After raising `bbb.warmPool`, compare
  the pool instance's launch time (`aws autoscaling describe-warm-pool`) with the apply's. If it launched before the
  hook was created, remove that pool instance, so that a new one launches under the hook. Not shown on a running stage.
- **The scaler's tags.** The scaler marks the slot groups at run time with tags under `bbb:scaler:`. The provider
  ignores that prefix (`ignore_tags` in `providers.tf`), so a plan neither removes nor shows them. Terraform writes no
  tag under it (`tools/test/terraform-runtime-tags.test.mjs`).
- **Names.** Functions, the topic, schedules and the rule have fixed names (`bbb-<stage>-...`) where CloudFormation
  generates them. Each slot's Auto Scaling group is named `Bbb-<stage>-Media-<slot>-<suffix>`. That is the prefix
  CloudFormation gives the groups of the stack `Bbb-<stage>-Media`, so the scaler's lifecycle rule matches it.
- **Deploy helpers.** db-users, smtp-password, greenlight-setup and the generation guard are called through
  `aws_lambda_invocation` (lifecycle scope CRUD) instead of custom resources.
- **Alarms and dashboard.** `terraform/modules/scaler/operations.tf` builds the same alarms of the front end, the data
  stores and TURN, and the same dashboard `bbb-<stage>`, as `cdk/lib/operations.ts`.
  `terraform/modules/scaler/alarms.tf` holds the scaler's own alarms. The alarm table, the thresholds and what to do are
  in [cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms). The module reads the full
  names (`arn_suffix`) of the load balancers and target groups and the services' names from the outputs of
  `terraform/modules/frontend` and `terraform/modules/media`. It reads the Aurora identifier and the Valkey id from
  `terraform/modules/data`. Unlike the CDK app's exports, these values can change in one apply. The parity check
  compares each alarm, with its metric math, and each dashboard widget, with its dimensions.
- **ALB access logs** (`albAccessLogs`). The ELB account of the region comes from the provider's own table
  (`data.aws_elb_service_account`, no AWS call). Unless `retainData` is set, the destroy empties the bucket
  (`force_destroy`), where the CDK app uses a custom resource.
- **Slot host rules** go on the HTTPS listeners of the Frontend module (output `listeners` of
  `terraform/modules/frontend`, input of `terraform/modules/media`), as in the CDK app.
- **`SCALER_PARAMS`** is compared parsed. `jsonencode` sorts the keys, the CDK app keeps the order of the
  configuration, and the handler parses it.
- **Greenlight's site settings** (`SITE_SETTINGS` of the setup task) are written key by key in the CDK app's order:
  RegistrationMethod, DefaultRecordingVisibility, BrandingImage. BrandingImage is `greenlight.brandingImage` or the demo
  logo `assets/greenlight/demo-logo.svg` (`filebase64`). `jsonencode` would sort the keys and write `<`, `>` and `&` as
  `\u003c`, `\u003e` and `\u0026`. The module undoes these escapes, as it does for the host files.
- **Media does not wait for the warm pool.** CloudFormation waits for the first pool instance. Terraform's slot groups
  are done at once (`wait_for_capacity_timeout = "0"`).
- **TURN instance refresh.** Both forms replace the TURN hosts with the same instance refresh when their launch
  template changes ([turn.md, Hosts, replacement and scale](turn.md#hosts-replacement-and-scale)). CloudFormation waits
  for it and rolls the stack back if it fails. `terraform apply` starts it and returns at once, and nothing rolls
  back. Follow it until its status is `Successful` before the next apply. The group's name is in the state, at
  `aws_autoscaling_group.turn[0]`:

  ```
  aws autoscaling describe-instance-refreshes --auto-scaling-group-name <group> --region eu-central-1
  ```

- **TURN desired capacity.** Both forms set the TURN group's desired capacity to `turn.hosts`, like its minimum, so a
  lower `turn.hosts` removes hosts. `apply` sets it and returns. The group drains each host that goes for 300 s before
  it terminates it.

With `retainData`, Terraform cannot keep the Valkey replication group as the CDK app does. It leaves a final snapshot
`bbb-<stage>-final` instead (`terraform/modules/data/cache.tf`).

**Load test.** The load generator is an extra deployment of the CDK app for any target
([cdk/README.md, Load test](../cdk/README.md#load-test)). Its target file names URLs, secret ARNs and security group
ids, no stack. So a stage of this Terraform form is a target as well. The Terraform form has no module for it.

## Proof evidence

Proof runs deployed and removed stages of this form in a test account, with a short `allowedIngressCidrs` list. Their
reports are kept outside the repository. On platform ecs they showed:

- The bootstrap created its 17 resources, and its destroy removed them in one attempt.
- An apply took about 28 minutes. The second plan was empty, also after the scaler had set its tags.
- Scalelite answered through the public ALB and `getServers` through the probe. A test meeting went through create,
  join, `getMeetings` and end. Greenlight answered 200 over a valid chain.
- After the apply there were no function errors, no alarm in ALARM and no `AccessDenied` on the stage key in
  CloudTrail.
- A hook event started an extra scaler run, which completed the drain hook of a host being scaled in. A start from the
  warm pool was released 16 s after the scaler asked for it.
- A headless browser joined a meeting through Scalelite, and a scale-in kept the host that held a participant.
- coturn refused private, loopback and instance metadata peers.
- With `waf` and `albAccessLogs` on, the web ACL sat on the public ALB, and access log objects arrived in the log
  bucket.
- The full tier of the acceptance suite passed its recording, recording callback and TURN checks.
- The targeted guard apply changed only the guard's input. The destroy took about 34 minutes, and no host waited for
  its termination hook. The stage key in `PendingDeletion` and the ACM validation records stayed, as expected.

On platform eks, a stage with two slots applied in 42 to 45 minutes. It was destroyed without `-target` in about 28
minutes. [platform-eks.md](platform-eks.md) has what the eks runs showed.

Not shown on a running stage of this form:

- a newer ECS AMI on a running generation
- an unconfirmed SNS e-mail subscription at the destroy
- the nightly retention run
- the guard's HTTP 429 answers with the real function (Guard order, above)
- the warm-up hook of a slot that becomes warm on an existing group (above)
- the relay ports, the prefix list of own hosts and the off-host recording hand-off, which are open points of
  [PROOF-RUN.md, What no offline check proves](../terraform/PROOF-RUN.md#what-no-offline-check-proves)
