variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "vpc_id" {
  description = "The VPC (output vpc_id of modules/network): the namespace resolves only inside it."
  type        = string
}

variable "key_arn" {
  description = "The stage's KMS key (output key_arn of modules/data): the Container Insights log group and ECS Exec sessions."
  type        = string
}

variable "subnet_ids" {
  description = "Platform eks: the isolated subnets (output isolated_subnet_ids of modules/network), where the control plane's network interfaces go; unused with platform ecs."
  type        = list(string)
  default     = []
}

variable "control_plane_security_group" {
  description = "Platform eks: the group eksControlPlane of modules/network; null with platform ecs."
  type        = string
  default     = null
}

variable "cluster_role_arn" {
  description = "Platform eks: the EKS cluster role (output eks_cluster_role_arn of modules/data); null with platform ecs."
  type        = string
  default     = null
}

variable "public_subnet_ids" {
  description = "Platform eks: the public subnets (output public_subnet_ids of modules/network), where the NodeClasses put the nodes (landing E04); unused with platform ecs."
  type        = list(string)
  default     = []
}

variable "node_security_groups" {
  description = "Platform eks: the groups the NodeClasses give the nodes, bbbHost and tasks of modules/network (landing E04); null with platform ecs."
  type        = map(string)
  default     = null
}

variable "applier_security_group" {
  description = "Platform eks: the group eksApplier of modules/network, the applier function's (landing E04); null with platform ecs."
  type        = string
  default     = null
}
