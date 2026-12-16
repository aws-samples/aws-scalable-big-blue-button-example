# TURN on platform eks (landing E08), the counterpart of EksTurnService in cdk/lib/turn-service.ts. The load balancer,
# listeners, certificate, name and target groups (type ip, tagged for the cluster) are those of turn.tf; here:
# - a role for Pod Identity, trusted by the pods of this account only, that reads exactly the TURN secret (what the ECS
#   execution role of coturn reads of it: the secret and kms:Decrypt of the stage key only through Secrets Manager and
#   only for that secret), associated with the service account coturn in bbb-turn;
# - the objects of modules/media/k8s-turn (NodeClass bbb-turn, NodePool turn with static capacity, coturn and its two
#   TargetGroupBindings), applied by the Cluster layer's applier function through aws_lambda_invocation, after the
#   association. On destroy (landing E12a, OnDelete delete: turn.hosts 0 or terraform destroy) the call removes those
#   objects (the Namespace bbb-turn is the Cluster layer's), as the call of a removed generation does; Terraform destroys it before the
#   target groups, the association and the role policy it refers to or depends on.
# No Elastic IP: each node takes a public IPv4 at launch (NodeClass associatePublicIPAddress). No security group or
# rule: the nodes take the TURN host group of modules/network.
# The root module's eks preview plans it (tests/media-eks.tftest.hcl); tests/turn-eks.tftest.hcl runs it on the module.

locals {
  turn_eks_on = local.turn_eks ? 1 : 0
}

resource "aws_iam_role" "turn_pod" {
  count       = local.turn_eks_on
  name_prefix = "bbb-${local.stage}-turn-pod-"
  description = "scalable-bigbluebutton ${local.stage}: coturn pods (Pod Identity), reads the TURN secret"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Principal = { Service = "pods.eks.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  tags = local.turn_tags
}

resource "aws_iam_role_policy" "turn_pod" {
  count = local.turn_eks_on
  name  = "turn-secret"
  role  = aws_iam_role.turn_pod[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], Resource = local.turn_secret_arn },
      {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = var.data.key_arn
        Condition = { StringEquals = {
          "kms:ViaService"                  = "secretsmanager.${local.region}.amazonaws.com"
          "kms:EncryptionContext:SecretARN" = [local.turn_secret_arn]
        } }
      },
    ]
  })
}

resource "aws_eks_pod_identity_association" "turn" {
  count           = local.turn_eks_on
  cluster_name    = var.cluster.eks.cluster_name
  namespace       = "bbb-turn"
  service_account = "coturn"
  role_arn        = aws_iam_role.turn_pod[0].arn
  tags            = local.turn_tags
}

module "turn_k8s" {
  source = "./k8s-turn"
  count  = local.turn_eks_on
  config = var.config
  refs = {
    node_role         = element(split("/", var.cluster.eks.node_role_arn), length(split("/", var.cluster.eks.node_role_arn)) - 1)
    public_subnet_ids = var.network.public_subnet_ids
    host_group        = var.network.security_group_ids["turnHost"]
    stage_key_arn     = var.data.key_arn
    region            = local.region
    secret_arn        = local.turn_secret_arn
    image             = var.registry.images["coturn"]
    target_groups     = { tcp = aws_lb_target_group.turn["tcp"].arn, udp = aws_lb_target_group.turn["udp"].arn }
  }
  entry_point = local.coturn_entry_point
  arguments   = local.coturn_arguments
}

# The input has the names of the helper's contract (automation dist/environment.json, k8sApply), as the CDK app passes.
resource "aws_lambda_invocation" "turn_k8s_apply" {
  count           = local.turn_eks_on
  function_name   = var.cluster.eks.applier_function
  lifecycle_scope = "CRUD"
  input = jsonencode({
    ClusterName = var.cluster.eks.cluster_name
    Region      = local.region
    Endpoint    = var.cluster.eks.endpoint
    CaData      = var.cluster.eks.ca_data
    Manifests   = jsonencode(module.turn_k8s[0].manifests)
    # Landing E11: the two TURN target groups, the only ones its bindings may fill.
    TargetGroups = jsonencode([aws_lb_target_group.turn["tcp"].arn, aws_lb_target_group.turn["udp"].arn])
    OnDelete     = "delete"
  })

  # The CSI driver reads the secret with the pod's identity as soon as a coturn pod starts.
  depends_on = [aws_eks_pod_identity_association.turn, aws_iam_role_policy.turn_pod]

  lifecycle {
    precondition {
      condition     = join(",", sort(keys(jsondecode(file("${path.module}/../../../automation/dist/environment.json")).k8sApply))) == "CaData,ClusterName,Endpoint,Manifests,OnDelete,Region,TargetGroups"
      error_message = "automation/dist/environment.json: the k8s-apply helper's contract changed; pass its properties here as the CDK app does (EksTurnService, cdk/lib/turn-service.ts)."
    }
  }
}
