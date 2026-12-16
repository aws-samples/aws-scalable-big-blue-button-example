variable "config" {
  description = "The checked configuration of the stage (output config of modules/config) with platform eks: stage, account, region, domain, vpcCidr, alertEmail, logRetentionDays, retainData, scaler, bbb, maintenance, eks and recording."
  type        = any
}

variable "network" {
  description = "The outputs of modules/network: isolated_subnet_ids, security_group_ids (probe, eksApplier) and own_hosts_prefix_list (id, arn)."
  type = object({
    isolated_subnet_ids   = list(string)
    security_group_ids    = map(string)
    own_hosts_prefix_list = object({ id = string, arn = string })
  })
}

variable "data" {
  description = "The outputs of modules/data: key_arn (the stage key), secret_arns (scaleliteApiSecret, bbbSharedSecret), and (landing E09) database and cache for the alarms and the dashboard."
  type = object({
    key_arn     = string
    secret_arns = map(string)
    database    = object({ cluster_identifier = string })
    cache       = object({ id = string })
  })
}

variable "frontend" {
  description = "Landing E09: the outputs of modules/frontend the alarms and the dashboard name: load_balancers (public, internal) and target_groups (scalelite-nginx, scalelite-nginx-internal, greenlight), full names."
  type = object({
    load_balancers = map(string)
    target_groups  = map(string)
  })
}

variable "media" {
  description = "Landing E09: output turn of modules/media (the NLB's and its target groups' full names; group is null on eks), null without TURN."
  type = object({
    turn = object({ load_balancer = string, target_groups = map(string), group = string })
  })
}

variable "cluster" {
  description = "The EKS cluster of modules/cluster: its name, the private endpoint of its Kubernetes API and the base64 of its CA certificate."
  type = object({
    name                  = string
    endpoint              = string
    certificate_authority = string
  })
}
