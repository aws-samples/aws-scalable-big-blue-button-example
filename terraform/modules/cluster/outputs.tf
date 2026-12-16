# What the CDK Cluster stack hands to later stacks (ClusterStack.cluster, .namespace, .hosts).

output "cluster_name" {
  description = "The cluster's name, bbb-<stage>: the hosts' ECS_CLUSTER and the instance roles' resource."
  value       = one(aws_ecs_cluster.this[*].name)
}

output "cluster_arn" {
  description = "The cluster's ARN: the services of later layers run on it."
  value       = one(aws_ecs_cluster.this[*].arn)
}

output "namespace" {
  description = "The Cloud Map namespace of Service Connect: id, ARN and name."
  value = local.ecs ? {
    id   = aws_service_discovery_private_dns_namespace.this[0].id
    arn  = aws_service_discovery_private_dns_namespace.this[0].arn
    name = aws_service_discovery_private_dns_namespace.this[0].name
  } : null
}

output "eks" {
  description = "Only with platform eks, else null: the EKS cluster (name, ARN, endpoint) and the node and applier roles (EksClusterStack)."
  value = local.ecs ? null : {
    cluster_name     = aws_eks_cluster.this[0].name
    cluster_arn      = aws_eks_cluster.this[0].arn
    endpoint         = aws_eks_cluster.this[0].endpoint
    node_role_arn    = aws_iam_role.eks_node[0].arn
    applier_role_arn = aws_iam_role.eks_applier[0].arn
    # Landing E05: the Frontend layer applies its objects with the same applier.
    applier_function = aws_lambda_function.k8s_apply[0].function_name
    ca_data          = aws_eks_cluster.this[0].certificate_authority[0].data
  }
}
