# Troubleshooting

Known failures and what to do. The alarms name their own next step
([cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms)), and
[operations.md, Runbook](operations.md#runbook) covers the situations they point to.

## Both forms and the CDK app

- **The first checks time out after the deploy.** An address your machine leaves from is missing in
  `allowedIngressCidrs`. The VPC flow log `/bbb/<stage>/vpc-flow-log` shows the source addresses that reached the ALB
  and were rejected. Add the address as `/32` and deploy again; only the Network stack changes.
- **The Data stack fails on its KMS key.** The service-linked role `AWSServiceRoleForECS` does not exist yet
  ([deploy-cdk.md, Once per account and region](deploy-cdk.md#once-per-account-and-region)).
- **A task does not start: `ResourceInitializationError ... AccessDeniedException: Access to KMS is not allowed`.** An
  ECS execution role may not decrypt a secret with the stage key. Every role that reads a secret gets the key, only
  through Secrets Manager, and `cdk/test/secret-key-grants.test.ts` checks it. If you see the error, compare the
  role's policy with the synthesized template.
- **CloudTrail shows `DryRunOperationException` on the stage key.** CloudWatch Logs, VPC Flow Logs and ECS probe
  their rights, and the answer is "allowed". That is no fault. `AccessDenied` on `kms:GenerateDataKey` would be one.
- **The Media stack waits an hour per host on a teardown.** The generation guard could not delete the termination
  hook, and its log group `/bbb/<stage>/generation-guard-helper` says why. The group waits for the hook's timeout and
  then goes. CloudTrail shows whether the guard did its work: one `DeleteLifecycleHook` call without an error per slot
  group.
- **A deploy fails at the generation guard** with "generation-guard refuses to remove slots that still run". Nothing
  was removed. Follow [operations.md, Generation guard](operations.md#generation-guard). For a version change, wait
  for the `generation-empty` mail.
- **No alarm mail arrives.** The SNS subscription is not confirmed. A mail scanner that opens links can confirm it
  too.
- **Greenlight mail does not arrive.** SES is in the sandbox and delivers only to verified addresses.
- **Image pulls fail with a rate limit.** No Docker Hub token is set, and the anonymous limit of Docker Hub is used up
  ([Docker Hub credentials](configuration.md#docker-hub-credentials-you-create-them-once-per-account)).
- **Certificates.** ACM validates each certificate through a record in the hosted zone, and the deploy waits until
  it is valid. The hosted zone must be the public zone of `domain`, delegated from its parent. The records stay after
  a teardown, and the next deployment of the same names uses them again.
- **Leftovers after a teardown.** See [deploy-cdk.md, Tear down](deploy-cdk.md#tear-down) for the Container Insights
  log group and the tagging API.

## Terraform form

The failures of the section above apply to the Terraform form too. These are its own:

- **The plan stops at `data.http.upstream`.** There is no network to `raw.githubusercontent.com`, or the file changed
  upstream and no longer matches the SHA-256 in `images.lock.json`.
- **Validate or plan fails on `automation/dist/`.** The automation build is missing or older than the code.
- **The first apply of a new stage stops at `ephemeral.aws_secretsmanager_secret_version`** with "couldn't find
  resource". Secrets Manager did not yet return a version written seconds before. The two reads wait for the EFS
  mount targets and for Valkey, which take minutes, so this should be rare. If it happens, run the plan and apply
  again: the second apply creates only what is missing.
- **The second plan is not empty.** Read the diff. A change in a slot's task definition would restart its tasks and
  end the meetings on its host. Do not apply it on a stage with users before you know why.
- **The targeted guard apply shows more than 1 change plus 1 per slot.** Answer `no`
  ([deploy-terraform.md, Teardown](deploy-terraform.md#teardown)).
- **An apply stops at a slot's guard call** ("generation-guard refuses to delete slots that still run", the address
  `module.media.aws_lambda_invocation.guard_slot["gN-k"]`). Nothing of the leaving slots went, but the slot calls that
  let their delete through left the state. Apply the previous `bbb` configuration first, which plans only `N to add`
  for those calls. Wait until the scaler has emptied the refused slot, then change the configuration again
  ([deploy-terraform.md, Where Terraform differs from the CDK app](deploy-terraform.md#where-terraform-differs-from-the-cdk-app),
  Guard order).
- **The destroy stops at the guard** ("generation-guard refuses to delete slots that still run"). `teardown_until` is
  missing or has passed. Repeat the targeted apply with a new time
  ([deploy-terraform.md, Teardown](deploy-terraform.md#teardown)), then the destroy.
- **A plan after a teardown fails on a name that exists.** Something of the old stage is left. The plan after a clean
  teardown wants to add everything again (exit 2) and fails on nothing.
