# Platform eks (landing E02), the counterpart of cdk/lib/eks-cluster-stack.ts: one EKS cluster with Auto Mode, its
# three parts on (compute, block storage, load balancing) and none of its built-in node pools; the Kubernetes API with
# a private endpoint only; the five control plane logs in a log group made first, with the stage retention and key; the
# stage key on the Kubernetes API data; access entries for the nodes, the applier and, with eks.adminRoleArn, the
# operators, none for whoever applies. Landing E04: no add-on here (they come with the landings that use them, E05 and
# E09; eks-cluster-stack.ts says why), and the applier of k8s.tf. Planned only in the preview (variable eks_preview;
# no -target since landing F10); landing E10 removes the guard.

locals {
  eks_on = !local.ecs
  # CONTROL_PLANE_LOGS and ACCESS_POLICY of eks-cluster-stack.ts.
  control_plane_logs = ["api", "audit", "authenticator", "controllerManager", "scheduler"]
  # The access entries by their CDK names: principal, type and access policy (all on the whole cluster).
  access_entries = local.eks_on ? merge(
    {
      NodeAccess    = { principal = aws_iam_role.eks_node[0].arn, type = "EC2", policy = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy" }
      ApplierAccess = { principal = aws_iam_role.eks_applier[0].arn, type = "STANDARD", policy = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy" }
    },
    try(var.config.eks.adminRoleArn, null) == null ? {} : {
      AdminAccess = { principal = var.config.eks.adminRoleArn, type = "STANDARD", policy = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy" }
    },
  ) : {}
}

# EKS writes the control plane logs here; made up front so that it has a retention and the stage key.
resource "aws_cloudwatch_log_group" "eks" {
  count             = local.eks_on ? 1 : 0
  name              = "/aws/eks/${local.cluster_name}/cluster"
  retention_in_days = var.config.logRetentionDays
  kms_key_id        = var.key_arn
  skip_destroy      = var.config.retainData
}

resource "aws_eks_cluster" "this" {
  count    = local.eks_on ? 1 : 0
  name     = local.cluster_name
  version  = var.config.eks.kubernetesVersion
  role_arn = var.cluster_role_arn

  # The control plane's network interfaces in the isolated subnets; no public endpoint, no address list.
  vpc_config {
    subnet_ids              = var.subnet_ids
    security_group_ids      = [var.control_plane_security_group]
    endpoint_private_access = true
    endpoint_public_access  = false
  }

  # Access entries only, and none for whoever applies: the entries below are the whole list.
  access_config {
    authentication_mode                         = "API"
    bootstrap_cluster_creator_admin_permissions = false
  }

  # Auto Mode runs networking, DNS and kube-proxy itself; no self-managed copies of them.
  bootstrap_self_managed_addons = false

  compute_config {
    enabled    = true
    node_pools = []
  }

  kubernetes_network_config {
    elastic_load_balancing {
      enabled = true
    }
  }

  storage_config {
    block_storage {
      enabled = true
    }
  }

  # The stage key encrypts all Kubernetes API data; resources has no effect since Kubernetes 1.28 but must be
  # ["secrets"] when set (EKS User Guide, "Default envelope encryption for all Kubernetes API Data").
  encryption_config {
    provider {
      key_arn = var.key_arn
    }
    resources = ["secrets"]
  }

  enabled_cluster_log_types = local.control_plane_logs

  # At the end of standard support EKS upgrades the cluster instead of charging extended support.
  upgrade_policy {
    support_type = "STANDARD"
  }

  depends_on = [aws_cloudwatch_log_group.eks]
}

# The role of the nodes of every NodeClass (landing E04): Pod Identity and image pulls only (EKS_NODE_POLICIES).
resource "aws_iam_role" "eks_node" {
  count       = local.eks_on ? 1 : 0
  name_prefix = "bbb-${local.stage}-eks-node-"
  description = "scalable-bigbluebutton ${local.stage}: EKS Auto Mode nodes (Pod Identity and image pulls only)"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "eks_node" {
  for_each   = toset(local.eks_on ? ["AmazonEKSWorkerNodeMinimalPolicy", "AmazonEC2ContainerRegistryPullOnly"] : [])
  role       = aws_iam_role.eks_node[0].name
  policy_arn = "arn:aws:iam::aws:policy/${each.key}"
}

# The role of the applier function (landings E03, E04): administrator of the Kubernetes API; in AWS only what k8s.tf
# gives it (log stream, the stage key through CloudWatch Logs, its network interfaces).
resource "aws_iam_role" "eks_applier" {
  count       = local.eks_on ? 1 : 0
  name_prefix = "bbb-${local.stage}-eks-applier-"
  description = "scalable-bigbluebutton ${local.stage}: applies the Kubernetes objects of the stage (cluster administrator, no AWS right)"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = var.config.account } }
    }]
  })
}

resource "aws_eks_access_entry" "this" {
  for_each      = local.access_entries
  cluster_name  = aws_eks_cluster.this[0].name
  principal_arn = each.value.principal
  type          = each.value.type
}

resource "aws_eks_access_policy_association" "this" {
  for_each      = local.access_entries
  cluster_name  = aws_eks_cluster.this[0].name
  principal_arn = aws_eks_access_entry.this[each.key].principal_arn
  policy_arn    = each.value.policy

  access_scope {
    type = "cluster"
  }
}
