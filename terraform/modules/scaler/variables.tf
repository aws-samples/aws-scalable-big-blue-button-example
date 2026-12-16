variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "recording_services" {
  description = "Output recording_services of modules/config (landings B11d, B11e): the retention run, its probe and the recording files function exist exactly then, as in the CDK Scaler stack (recordingServices())."
  type        = bool
}

variable "network" {
  description = "The outputs of modules/network: isolated_subnet_ids, security_group_ids (probe; recordingFiles while recording_services) and own_hosts_prefix_list (id, arn: the list the scaler keeps, landing S1-05b)."
  type = object({
    isolated_subnet_ids   = list(string)
    security_group_ids    = map(string)
    own_hosts_prefix_list = object({ id = string, arn = string })
  })
}

variable "data" {
  description = "The outputs of modules/data: key_arn (the stage key), secret_arns (scaleliteApiSecret, bbbSharedSecret) and file_system (arn, access_points with unpublished while recording_services)."
  type = object({
    key_arn     = string
    secret_arns = map(string)
    file_system = object({
      arn           = string
      access_points = map(object({ id = string, arn = string }))
    })
    # The dimensions of the Aurora and Valkey alarms and the dashboard.
    database = object({ cluster_identifier = string })
    cache    = object({ id = string })
  })
}

variable "frontend" {
  description = "Landing OBS1: the outputs of modules/frontend the alarms and the dashboard name: load_balancers (public, internal), target_groups (scalelite-nginx, scalelite-nginx-internal, greenlight), services and desired_counts by service name."
  type = object({
    load_balancers = map(string)
    target_groups  = map(string)
    services       = map(string)
    desired_counts = map(number)
  })
}

variable "media" {
  description = "Landing OBS1: output turn of modules/media (the NLB's and its target groups' full names, and the TURN Auto Scaling group's name), null without TURN hosts."
  type = object({
    turn = object({ load_balancer = string, target_groups = map(string), group = string })
  })
}
