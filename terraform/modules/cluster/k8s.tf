# Platform eks (landing E04), the counterpart of k8sApplier() in cdk/lib/eks-cluster-stack.ts and of
# cdk/lib/k8s-manifests.ts: the applier function (automation/src/k8s-apply.ts, handler index.k8sApply) in the isolated
# subnets, called by Terraform through aws_lambda_invocation (lifecycle_scope CRUD) instead of a CloudFormation custom
# resource, with the manifests of assets/k8s/ filled at plan time from the configuration and this layer's own values.
# - A placeholder is a whole JSON string "${name}" and becomes the JSON of the value (k8s-manifests.ts fill()): the
#   regex below turns it into ${jsonencode(v.name)} and templatestring fills it. A "${" or "%{" anywhere else stops
#   the plan (precondition), and so does a name without a value.
# - The applier role (eks.tf) gets its log stream, the stage key only through CloudWatch Logs and the network
#   interfaces Lambda attaches; no other AWS right. No aws_lambda_permission: no service and no other account may
#   invoke the function. In the cluster it is administrator: EKS has no narrower access policy that may create
#   ClusterRoles, NodeClasses, NodePools and admission policies; the applier's content guard narrows what it applies.
# - On destroy the call does nothing: the objects go with the cluster.

locals {
  k8s_dir = "${path.module}/../../../assets/k8s"
  # The templates in the order of k8sManifests(); nodepool-media.json once per generation.
  k8s_raw       = { for f in ["network-policy-controller", "namespaces", "nodeclasses", "nodepool-media", "nodepool-frontend", "rbac", "admission", "networkpolicies"] : f => file("${local.k8s_dir}/${f}.json") }
  k8s_templates = { for f, t in local.k8s_raw : f => replace(t, "/\"\\$\\{([A-Za-z]+)\\}\"/", "$${jsonencode(v.$1)}") }
  # MEDIA_VOLUME_GIB of k8s-manifests.ts.
  k8s_values = {
    nodeRole           = one(aws_iam_role.eks_node[*].name)
    publicSubnetTerms  = [for s in var.public_subnet_ids : { id = s }]
    mediaGroupTerms    = [{ id = try(var.node_security_groups.bbbHost, null) }]
    frontendGroupTerms = [{ id = try(var.node_security_groups.tasks, null) }]
    stageKeyArn        = var.key_arn
    mediaVolumeSize    = "130Gi"
    expireAfter        = "${try(var.config.eks.nodeMaxAgeHours, 0)}h"
    # Landing F16 (PE2f-F3, option C): the pod's grace plus eks.forcedDrainHours, as k8s-manifests.ts.
    terminationGracePeriod = "${2 * try(var.config.eks.forcedDrainHours, 0)}h"
    frontendInstanceTypes  = try(var.config.eks.frontendInstanceTypes, [])
    # mediaSnatPolicy of k8s-manifests.ts (landing F15, PE2e-F1): Disabled only with TURN hosts, as the Secrets Manager endpoint.
    mediaSnatPolicy = var.config.turn.hosts > 0 ? "Disabled" : "Random"
  }
  generations = concat([var.config.bbb.generation], [for r in try(var.config.bbb.retiring, []) : r.generation])
  # Filled only with platform eks; the files are read either way.
  k8s_manifests = flatten([for on in(local.eks_on ? [true] : []) : concat(
    jsondecode(templatestring(local.k8s_templates["network-policy-controller"], { v = local.k8s_values })),
    jsondecode(templatestring(local.k8s_templates["namespaces"], { v = local.k8s_values })),
    jsondecode(templatestring(local.k8s_templates["nodeclasses"], { v = local.k8s_values })),
    flatten([for g in local.generations : jsondecode(templatestring(local.k8s_templates["nodepool-media"], {
      v = merge(local.k8s_values, { generation = g, pool = "bbb-${g}", mediaInstanceTypes = [var.config.bbb.instanceType], mediaNodeLimit = tostring(var.config.bbb.maxHosts + 1) })
    }))]),
    flatten([for f in ["nodepool-frontend", "rbac", "admission", "networkpolicies"] : jsondecode(templatestring(local.k8s_templates[f], { v = local.k8s_values }))]),
  )])
  automation_dir = "${path.module}/../../../automation/dist"
}

resource "aws_cloudwatch_log_group" "k8s_apply" {
  count             = local.eks_on ? 1 : 0
  name              = "/bbb/${local.stage}/k8s-apply-helper"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.key_arn
  skip_destroy      = var.config.retainData
}

resource "aws_iam_role_policy" "eks_applier" {
  #checkov:skip=CKV_AWS_290:Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the applier's interfaces with the function's role.
  #checkov:skip=CKV_AWS_355:DescribeNetworkInterfaces has no resource-level permission, and the interfaces exist only after Lambda creates them.
  count = local.eks_on ? 1 : 0
  name  = "k8s-apply"
  role  = aws_iam_role.eks_applier[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.k8s_apply[0].arn}:*" },
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = var.key_arn
        Condition = { StringEquals = { "kms:ViaService" = "logs.${var.config.region}.amazonaws.com" } }
      },
      # APPLIER_VPC_ACTIONS of eks-cluster-stack.ts.
      {
        Effect   = "Allow"
        Action   = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
        Resource = "*"
      },
    ]
  })
}

resource "aws_lambda_function" "k8s_apply" {
  #checkov:skip=CKV_AWS_116:Terraform invokes the helper and receives its answer or its failure; a dead-letter queue would hold events nobody waits for.
  #checkov:skip=CKV_AWS_272:The code is the repository's own automation build, checked by its hash (source_code_hash); no signing profile exists for it, as in the CDK app.
  #checkov:skip=CKV_AWS_50:A deploy helper that runs once per apply; its log group under the stage key is enough, as in the CDK app.
  #checkov:skip=CKV_AWS_173:The function has no environment variables.
  count                          = local.eks_on ? 1 : 0
  function_name                  = "bbb-${local.stage}-k8s-apply"
  description                    = "scalable-bigbluebutton ${local.stage}: deploy helper k8s-apply"
  filename                       = "${local.automation_dir}/automation.zip"
  source_code_hash               = filebase64sha256("${local.automation_dir}/automation.zip")
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.k8sApply"
  role                           = aws_iam_role.eks_applier[0].arn
  timeout                        = 900
  memory_size                    = 256
  reserved_concurrent_executions = 1

  vpc_config {
    subnet_ids         = var.subnet_ids
    security_group_ids = [var.applier_security_group]
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.k8s_apply[0].name
  }

  depends_on = [aws_iam_role_policy.eks_applier]
}

resource "aws_lambda_function_event_invoke_config" "k8s_apply" {
  count                  = local.eks_on ? 1 : 0
  function_name          = aws_lambda_function.k8s_apply[0].function_name
  qualifier              = "$LATEST"
  maximum_retry_attempts = 0
}

# The input has the names of the helper's contract (automation dist/environment.json, k8sApply), as the CDK app passes.
resource "aws_lambda_invocation" "k8s_apply" {
  count           = local.eks_on ? 1 : 0
  function_name   = aws_lambda_function.k8s_apply[0].function_name
  lifecycle_scope = "CRUD"
  input = jsonencode({
    ClusterName = aws_eks_cluster.this[0].name
    Region      = var.config.region
    Endpoint    = aws_eks_cluster.this[0].endpoint
    CaData      = aws_eks_cluster.this[0].certificate_authority[0].data
    Manifests   = jsonencode(local.k8s_manifests)
    # No TargetGroupBinding in this list; its objects go with the cluster (landing E11).
    TargetGroups = "[]"
    OnDelete     = "keep"
  })

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(jsondecode(file("${local.automation_dir}/environment.json")).k8sApply))) == "CaData,ClusterName,Endpoint,Manifests,OnDelete,Region,TargetGroups"
      error_message = "automation/dist/environment.json: the k8s-apply helper's contract changed; pass its properties here as the CDK app does (k8sApplier, cdk/lib/eks-cluster-stack.ts)."
    }
    precondition {
      condition     = alltrue([for t in values(local.k8s_raw) : length(regexall("\\$\\{|%\\{", replace(t, "/\"\\$\\{([A-Za-z]+)\\}\"/", ""))) == 0])
      error_message = "assets/k8s: a placeholder must be a whole JSON string \"$${name}\" (cdk/lib/k8s-manifests.ts fill())."
    }
  }

  # After the access entries of the applier (its first call is authorized) and of the nodes (the NodeClasses name them).
  depends_on = [aws_eks_access_policy_association.this, aws_lambda_function_event_invoke_config.k8s_apply]
}
