variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "recording_services" {
  description = "Whether Scalelite keeps its recording services on (output recording_services of modules/config, landings B11d, B11e): RECORDING_DISABLED is its negation."
  type        = bool
}

variable "network" {
  description = "The outputs of modules/network: vpc_id, public_subnet_ids, isolated_subnet_ids, security_group_ids (alb, internalAlb, tasks) and ports."
  type = object({
    vpc_id              = string
    public_subnet_ids   = list(string)
    isolated_subnet_ids = list(string)
    security_group_ids  = map(string)
    ports               = map(number)
  })
}

variable "data" {
  description = "The outputs of modules/data: the stage key, Aurora (cluster ARN, endpoint, admin secret), the application database users, the generated secrets, REDIS_URL per client and EFS with its access points."
  type = object({
    key_arn = string
    database = object({
      cluster_arn      = string
      endpoint         = string
      admin_secret_arn = string
    })
    app_databases = map(object({
      user       = string
      database   = string
      createDb   = bool
      secret_arn = string
    }))
    secret_arns           = map(string)
    redis_url_secret_arns = map(string)
    file_system = object({
      id            = string
      arn           = string
      access_points = map(object({ id = string, arn = string }))
    })
  })
}

variable "registry" {
  description = "The outputs of modules/registry: images (reference by key), repository_arns (repository by key, null straight from Docker Hub) and pull (the actions of a pull grant)."
  type = object({
    images          = map(string)
    repository_arns = map(string)
    pull = object({
      repository_actions    = list(string)
      authorization_actions = list(string)
    })
  })
}

variable "cluster" {
  description = "The outputs of modules/cluster: cluster_name, cluster_arn and the Service Connect namespace; with platform eks those are null and eks holds the EKS cluster and its applier (landing E05)."
  type = object({
    cluster_name = string
    cluster_arn  = string
    namespace    = object({ id = string, arn = string, name = string })
    eks          = optional(any)
  })
}

variable "eks_addons" {
  description = "Output eks_addons of modules/config: the add-on versions of eks.lock.json by name (platform eks, landing E05)."
  type        = map(string)
}
