# The generation guard (GenerationGuard of cdk/lib/deploy-helpers.ts): a deploy
# must not remove a slot that still runs. The same function from the shared automation build (automation/dist), called
# by Terraform through aws_lambda_invocation with lifecycle_scope CRUD instead of a CloudFormation custom resource
# (automation/src/lifecycle.ts). Its input lists every slot of every generation in the order of their numbers; on an
# update, a slot that leaves the list must not run.
# Difference to CDK: Terraform passes no stack, so on a delete the guard
# cannot tell a teardown of the whole stage from a removal and refuses both while a slot runs. The operator's teardown
# decision is the input TeardownUntil (variable teardown_until, a time in UTC at most 24 hours ahead): an apply writes it
# into the state, and the destroy that follows, which calls the guard with the input of the last apply, lets the
# delete through and drops the termination hooks as a CloudFormation stack teardown does. Without it, or
# after that time, a running slot is refused as before (terraform/README.md, Teardown).
# Platform eks (landing E06c, EksGenerationGuard of cdk/lib/eks-media-stack.ts): the same six resources with handler
# index.generationGuardEks, which reads the slot Deployments and pods through its own kube function (guard_kube below,
# KUBE_CALLS=guard, read only, in the isolated subnets with the applier's group, access entry with the Kubernetes group
# bbb-generation-guard and no access policy; the RBAC of assets/k8s/rbac.json decides). Its role may invoke that function
# and nothing else; it has no termination hook to delete. The guard waits for every generation's applier call.
# Landing E14 (finding of the E13 verification): Terraform destroys what leaves the configuration before it updates what
# depends on it, so the guard's update comes after a removed generation's applier call has deleted its Deployments.
# Landing E15b: on both platforms one more guard call per slot (guard_slot below) checks before anything of its slot or
# generation is destroyed: a removed generation and the slots that a lower bbb.maxHosts removes.
# Each resource has count (landing E06b; 1 on both platforms since E06c), and the moved blocks at the end keep existing states.

locals {
  automation_zip = "${path.module}/../../../automation/dist/automation.zip"
  guard          = 1
  guard_kube     = local.eks ? 1 : 0
  # Platform ecs: Auto Scaling reads and the hook delete of the slot groups. Platform eks: the guard's kube function.
  # (Indexed, not a conditional: the two lists have different shapes.)
  guard_statements = [
    [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = try(aws_lambda_function.guard_kube[0].arn, null) }],
    [
      { Effect = "Allow", Action = "autoscaling:DescribeAutoScalingGroups", Resource = "*" },
      {
        Effect   = "Allow"
        Action   = "autoscaling:DeleteLifecycleHook"
        Resource = "arn:aws:autoscaling:${local.region}:${local.account}:autoScalingGroup:*:autoScalingGroupName/*"
        Condition = {
          StringEquals = { "aws:ResourceTag/project" = "scalable-bigbluebutton", "aws:ResourceTag/stage" = local.stage }
          Null         = { "aws:ResourceTag/bbb:slot" = "false" }
        }
      },
    ],
  ][local.eks ? 0 : 1]
}

resource "aws_iam_role" "guard" {
  count       = local.guard
  name_prefix = "bbb-${local.stage}-guard-"
  description = "scalable-bigbluebutton ${local.stage}: deploy helper generation-guard"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_cloudwatch_log_group" "guard" {
  count             = local.guard
  name              = "/bbb/${local.stage}/generation-guard-helper"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

# DescribeAutoScalingGroups has no resource-level permission; the call filters on the slot, project and stage tags.
# DeleteLifecycleHook only on this stage's slot groups, as in CDK; the guard uses it only in a teardown:
# here a delete with a valid TeardownUntil. On eks only the guard's kube function (local.guard_statements).
# No cloudformation:DescribeStacks: there is no stack.
resource "aws_iam_role_policy" "guard" {
  count = local.guard
  name  = "generation-guard"
  role  = aws_iam_role.guard[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{ Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.guard[0].arn}:*" }],
      local.guard_statements,
      [local.log_key_statement],
    )
  })
}

resource "aws_lambda_function" "guard" {
  #checkov:skip=CKV_AWS_116:Terraform invokes the helper and receives its answer or its failure; a dead-letter queue would hold events nobody waits for.
  #checkov:skip=CKV_AWS_117:The helper only calls the Auto Scaling API (on eks: Lambda, its kube function); without a NAT gateway a VPC would cut it off from it.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:A deploy helper that runs once per apply; its log group under the stage key is enough, as in the CDK app.
  #checkov:skip=CKV_AWS_173:The function has no environment variables.
  count                          = local.guard
  function_name                  = "bbb-${local.stage}-generation-guard"
  description                    = "scalable-bigbluebutton ${local.stage}: deploy helper generation-guard"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = local.eks ? "index.generationGuardEks" : "index.generationGuard"
  role                           = aws_iam_role.guard[0].arn
  timeout                        = 900
  memory_size                    = 256
  reserved_concurrent_executions = 1

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.guard[0].name
  }

  # No call before the rights exist.
  depends_on = [aws_iam_role_policy.guard]
}

resource "aws_lambda_function_event_invoke_config" "guard" {
  count                  = local.guard
  function_name          = aws_lambda_function.guard[0].function_name
  qualifier              = "$LATEST"
  maximum_retry_attempts = 0
}

# On a teardown (terraform destroy) destroyed before anything whose removal ends a meeting: every slot's Auto Scaling
# group, daemon services and host rules, on eks every generation's applier call (the slot Deployments), through the
# guard_slot calls it depends on. Not so on an apply that removes a generation or a slot: Terraform destroys those first
# and updates this call afterwards (measured with Terraform 1.17.2, landings E14 and E15b), so its update check comes
# too late for them; guard_slot below checks before (terraform/README.md, Where Terraform differs).
resource "aws_lambda_invocation" "guard" {
  count           = local.guard
  function_name   = aws_lambda_function.guard[0].function_name
  lifecycle_scope = "CRUD"
  # HookName: the slot groups' termination hook (TERMINATION_HOOK), the contract with the slot groups. KubeFunction on eks
  # (GENERATION_GUARD_EKS_PROPERTIES). TeardownUntil only while the operator sets teardown_until; the CDK app never passes it.
  input = jsonencode(merge(
    { Project = "scalable-bigbluebutton", Stage = local.stage, Slots = local.slot_names },
    [{ KubeFunction = try(aws_lambda_function.guard_kube[0].function_name, null) }, { HookName = "bbb-drain" }][local.eks ? 0 : 1],
    var.teardown_until == null ? {} : { TeardownUntil = var.teardown_until },
  ))

  # On a teardown Terraform destroys this call first, so a slot's drain hook goes only after the guard let it through.
  # When an apply removes a slot or a generation, its hook, group and service go before this call's update (measured
  # in landing E15b); guard_slot has checked them before. Through guard_slot, `-target` on this call also carries the
  # slot calls, so the teardown's targeted apply writes TeardownUntil into all of them (terraform/README.md, Teardown).
  depends_on = [aws_autoscaling_group.slot, aws_autoscaling_lifecycle_hook.slot, aws_ecs_service.slot, aws_lambda_invocation.k8s_slots, aws_lambda_invocation.guard_slot]

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(jsondecode(file("${path.module}/../../../automation/dist/environment.json"))[local.eks ? "generationGuardEks" : "generationGuard"]))) == (local.eks ? "KubeFunction,Project,Slots,Stage" : "HookName,Project,Slots,Stage")
      error_message = "automation/dist/environment.json: the generation-guard helper's contract changed; pass its properties here as the CDK app does (GenerationGuard of cdk/lib/deploy-helpers.ts, EksGenerationGuard of cdk/lib/eks-media-stack.ts)."
    }
  }
}

# Landing E15b (E14 on eks per generation): the same guard function once per slot, with that slot alone, on both
# platforms. It depends on everything of the slots and generations whose destroy would end a meeting or cut it off:
# on ecs the slot groups, termination hooks, daemon services and the generations' role policies and log metric filters,
# on eks the applier calls (with their Pod Identity and target groups), on both the host rules (and through them the
# target groups). So when a generation or, by a lower bbb.maxHosts, a slot leaves the configuration, Terraform destroys
# this call first: its delete refuses while the slot runs, and since depends_on names whole resources, nothing of any
# leaving slot or generation goes (measured with Terraform 1.17.2, landing E15b). A refused delete keeps the call in the
# state, so the next apply asks again for that slot. The calls are deleted in parallel: those let through before a
# refusal leave the state, so after a refused apply the previous configuration is applied first (terraform/README.md). With the function's reserved concurrency 1, a call made while another runs gets
# HTTP 429, which the provider repeats. Its create makes no AWS call; a teardown needs teardown_until as for the guard
# above. No HookName: the guard above drops the hooks. No right added: Terraform already invokes this function. The CDK
# app has no such call: CloudFormation updates its guard before it deletes anything in its cleanup phase.
resource "aws_lambda_invocation" "guard_slot" {
  for_each        = local.slots
  function_name   = aws_lambda_function.guard[0].function_name
  lifecycle_scope = "CRUD"
  input = jsonencode(merge(
    { Project = "scalable-bigbluebutton", Stage = local.stage, Slots = [each.key] },
    local.eks ? { KubeFunction = aws_lambda_function.guard_kube[0].function_name } : {},
    var.teardown_until == null ? {} : { TeardownUntil = var.teardown_until },
  ))

  depends_on = [
    aws_autoscaling_group.slot, aws_autoscaling_lifecycle_hook.slot, aws_ecs_service.slot, aws_lb_listener_rule.slot, aws_lambda_invocation.k8s_slots,
    aws_iam_role_policy.slot_instance, aws_iam_role_policy.slot_instance_host_metrics, aws_iam_role_policy_attachment.slot_instance_ssm,
    aws_iam_role_policy.slot_execution, aws_iam_role_policy.slot_task, aws_cloudwatch_log_metric_filter.handoff_failures,
  ]
}

# Landing E15b: guard_slot replaces E14's call per generation. Forgotten, not destroyed: its delete would ask the guard
# about every slot of every generation and refuse the upgrade while any runs.
removed {
  from = aws_lambda_invocation.guard_generation
  lifecycle {
    destroy = false
  }
}

# ---- platform eks: the guard's kube function (landing E06c), as the scaler's in modules/scaler/eks

resource "aws_iam_role" "guard_kube" {
  count       = local.guard_kube
  name_prefix = "bbb-${local.stage}-guard-kube-"
  description = "scalable-bigbluebutton ${local.stage}: generation guard's kube function"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_cloudwatch_log_group" "guard_kube" {
  count             = local.guard_kube
  name              = "/bbb/${local.stage}/generation-guard-kube"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.data.key_arn
  skip_destroy      = var.config.retainData
}

# Its log stream, the log key and the network interface actions of AWSLambdaVPCAccessExecutionRole; no other AWS right.
resource "aws_iam_role_policy" "guard_kube" {
  #checkov:skip=CKV_AWS_290:Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the guard kube function's interfaces with the function's role.
  #checkov:skip=CKV_AWS_355:DescribeNetworkInterfaces has no resource-level permission, and the interfaces exist only after Lambda creates them.
  count = local.guard_kube
  name  = "kube"
  role  = aws_iam_role.guard_kube[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.guard_kube[0].arn}:*" },
      local.log_key_statement,
      {
        Effect   = "Allow"
        Action   = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
        Resource = "*"
      },
    ]
  })
}

# Its Kubernetes identity: the group bbb-generation-guard, no access policy association.
resource "aws_eks_access_entry" "guard_kube" {
  count             = local.guard_kube
  cluster_name      = var.cluster.eks.cluster_name
  principal_arn     = aws_iam_role.guard_kube[0].arn
  type              = "STANDARD"
  kubernetes_groups = ["bbb-generation-guard"]
}

resource "aws_lambda_function" "guard_kube" {
  #checkov:skip=CKV_AWS_116:Called synchronously by the generation guard, which gets the answer or the error; a dead-letter queue would hold nothing.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:As in the CDK app: its log group under the stage key; no X-Ray.
  #checkov:skip=CKV_AWS_173:The environment holds the cluster name, its endpoint and its public CA certificate, no secret.
  count                          = local.guard_kube
  function_name                  = "bbb-${local.stage}-generation-guard-kube"
  description                    = "scalable-bigbluebutton ${local.stage}: generation guard kube (platform eks)"
  filename                       = local.automation_zip
  source_code_hash               = filebase64sha256(local.automation_zip)
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.kube"
  role                           = aws_iam_role.guard_kube[0].arn
  timeout                        = 30
  memory_size                    = 256
  reserved_concurrent_executions = 1

  vpc_config {
    subnet_ids         = var.network.isolated_subnet_ids
    security_group_ids = [var.network.security_group_ids["eksApplier"]]
  }
  environment {
    variables = { CLUSTER_NAME = var.cluster.eks.cluster_name, CLUSTER_ENDPOINT = var.cluster.eks.endpoint, CLUSTER_CA = var.cluster.eks.ca_data, KUBE_CALLS = "guard" }
  }
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.guard_kube[0].name
  }
  lifecycle {
    precondition {
      condition     = join(",", sort(keys(jsondecode(file("${path.module}/../../../automation/dist/environment.json")).kube))) == "CLUSTER_CA,CLUSTER_ENDPOINT,CLUSTER_NAME,KUBE_CALLS"
      error_message = "automation/dist/environment.json: the kube function reads other variables; pass them here as the CDK app does (EksGenerationGuard of cdk/lib/eks-media-stack.ts)."
    }
  }
  # Its first call is authorized: its rights and its access entry exist.
  depends_on = [aws_iam_role_policy.guard_kube, aws_eks_access_entry.guard_kube]
}

moved {
  from = aws_iam_role.guard
  to   = aws_iam_role.guard[0]
}

moved {
  from = aws_cloudwatch_log_group.guard
  to   = aws_cloudwatch_log_group.guard[0]
}

moved {
  from = aws_iam_role_policy.guard
  to   = aws_iam_role_policy.guard[0]
}

moved {
  from = aws_lambda_function.guard
  to   = aws_lambda_function.guard[0]
}

moved {
  from = aws_lambda_function_event_invoke_config.guard
  to   = aws_lambda_function_event_invoke_config.guard[0]
}

moved {
  from = aws_lambda_invocation.guard
  to   = aws_lambda_invocation.guard[0]
}
