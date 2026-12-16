# Platform eks (landing E06b), the counterpart of cdk/lib/eks-media-stack.ts: the slots of each generation as the
# Kubernetes objects of modules/media/k8s-slots, behind the target groups and host rules of slots.tf (type ip with the
# cluster's tag on eks), with the stage's copy of the default presentation (presentation.tf). Here, per generation:
# - a role for Pod Identity, trusted by the pods of this account only, that reads exactly the secrets the ECS execution
#   roles of its slots read (local.slot_secrets) and the stage key only through Secrets Manager and only for those,
#   associated with the generation's service account bbb-<g>-slot in bbb-media;
# - one call of the Cluster layer's applier function with the generation's objects, after the association and the
#   stored default.pdf. On destroy (landing E11, OnDelete delete) the call removes the generation's objects from the
#   cluster: each slot's guard call (guard.tf, guard_slot) is destroyed before, and refuses while its slot still runs.

locals {
  eks_generations = local.eks ? local.generations : {}
}

resource "aws_iam_role" "slot_pod" {
  for_each    = local.eks_generations
  name_prefix = "bbb-${local.stage}-${each.key}-pod-"
  description = "${local.stage}: BigBlueButton slot pods of ${each.key} (Pod Identity), read their secrets"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Principal = { Service = "pods.eks.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  tags = { "bbb:generation" = each.key }
}

resource "aws_iam_role_policy" "slot_pod" {
  for_each = local.eks_generations
  name     = "secrets"
  role     = aws_iam_role.slot_pod[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = values(local.slot_secrets) },
      {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = var.data.key_arn
        Condition = { StringEquals = {
          "kms:ViaService"                  = "secretsmanager.${local.region}.amazonaws.com"
          "kms:EncryptionContext:SecretARN" = values(local.slot_secrets)
        } }
      },
    ]
  })
}

resource "aws_eks_pod_identity_association" "slot" {
  for_each        = local.eks_generations
  cluster_name    = var.cluster.eks.cluster_name
  namespace       = "bbb-media"
  service_account = "bbb-${each.key}-slot"
  role_arn        = aws_iam_role.slot_pod[each.key].arn
  tags            = { "bbb:generation" = each.key }
}

module "k8s_slots" {
  source         = "./k8s-slots"
  for_each       = local.eks_generations
  config         = var.config
  generation     = each.key
  recording      = each.value.recording
  images         = { for k, ref in var.registry.images : trimprefix(k, "${each.value.images}/") => ref if startswith(k, "${each.value.images}/") }
  upstream_files = var.upstream_files
  target_groups  = { for s, v in local.slots : s => { public = aws_lb_target_group.slot["${s}/public"].arn, internal = aws_lb_target_group.slot["${s}/internal"].arn } if v.generation == each.key }
  secret_arns    = local.slot_secrets
  file_system_id = var.data.file_system.id
  access_points  = { spool = var.data.file_system.access_points["spool"].id, handoff = try(var.data.file_system.access_points["handoff"].id, null) }
}

# The input has the names of the helper's contract (automation dist/environment.json, k8sApply), as the CDK app passes.
resource "aws_lambda_invocation" "k8s_slots" {
  for_each        = local.eks_generations
  function_name   = var.cluster.eks.applier_function
  lifecycle_scope = "CRUD"
  input = jsonencode({
    ClusterName = var.cluster.eks.cluster_name
    Region      = local.region
    Endpoint    = var.cluster.eks.endpoint
    CaData      = var.cluster.eks.ca_data
    Manifests   = jsonencode(module.k8s_slots[each.key].manifests)
    # Landing E11: the generation's own target groups, the only ones its bindings may fill; on destroy (the generation
    # left the configuration and the guard let it go) the call removes its objects from the cluster.
    TargetGroups = jsonencode(flatten([for s, v in local.slots : [aws_lb_target_group.slot["${s}/public"].arn, aws_lb_target_group.slot["${s}/internal"].arn] if v.generation == each.key]))
    OnDelete     = "delete"
  })

  # The pods read their secrets with the association (its role's policy first), and the default slide once stored.
  depends_on = [aws_eks_pod_identity_association.slot, aws_iam_role_policy.slot_pod, aws_lambda_invocation.default_presentation]

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(jsondecode(file("${path.module}/../../../automation/dist/environment.json")).k8sApply))) == "CaData,ClusterName,Endpoint,Manifests,OnDelete,Region,TargetGroups"
      error_message = "automation/dist/environment.json: the k8s-apply helper's contract changed; pass its properties here as the CDK app does (EksMediaStack, cdk/lib/eks-media-stack.ts)."
    }
  }
}
