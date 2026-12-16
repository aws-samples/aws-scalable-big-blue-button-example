variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "network" {
  description = "The outputs of modules/network: vpc_id, public_subnet_ids, isolated_subnet_ids (the hand-off files function, landing S1-06c), security_group_ids, ports."
  type = object({
    vpc_id              = string
    public_subnet_ids   = list(string)
    isolated_subnet_ids = optional(list(string), [])
    security_group_ids  = map(string)
    ports               = map(number)
  })
}

variable "data" {
  description = "The outputs of modules/data: key_arn (the stage key), secret_arns (the generated secrets by their CDK names), livekit_keys_secret_arn, and file_system (id, arn, access_points with spool)."
  type = object({
    key_arn                 = string
    secret_arns             = map(string)
    livekit_keys_secret_arn = string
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
  description = "The outputs of modules/cluster: cluster_name and cluster_arn; with platform eks also eks (the EKS cluster's name, endpoint and CA, the node role and the applier function; landing E06b reads them for the slots, landing E08 for TURN)."
  type = object({
    cluster_name = string
    cluster_arn  = string
    # modules/cluster's output eks (null with platform ecs); applier_function and ca_data since landing E05.
    eks = optional(object({
      cluster_name     = string
      endpoint         = string
      ca_data          = string
      node_role_arn    = string
      applier_function = string
    }))
  })
}

variable "generations" {
  description = "generations.lock.json (output generations of modules/config): per generation the host image set it runs (images)."
  type        = map(object({ images = string }))
}

variable "upstream_files" {
  description = "The content of each single upstream file of images.lock.json by key (scalelite-post-publish), fetched and checked against its SHA-256 by the root module (data.http.upstream)."
  type        = map(string)
}

variable "listeners" {
  description = "The HTTPS listeners of the public and the internal ALB the slots' host rules go on (Frontend layer, landing T07); null until then: target groups without rules."
  type        = object({ public = string, internal = string })
  default     = null
}

variable "teardown_until" {
  description = "The operator's teardown decision for the generation guard (TeardownUntil, landing T09): a time in UTC at most 24 hours ahead, checked by the guard; null: no teardown, the guard refuses to delete a running slot."
  type        = string
  default     = null
}
