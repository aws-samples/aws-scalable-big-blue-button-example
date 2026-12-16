variable "config" {
  description = "The configuration to deploy: config/<config>.json, its name is the stage (the CDK app's -c config=<config>)."
  type        = string
}

variable "config_dir" {
  description = "The directory of <config>.json, relative to terraform/. Only tests set it, to read config/invalid/ and config/valid/."
  type        = string
  default     = "../config"
}

variable "generations_lock" {
  description = "The generations lock file bbb.generation and bbb.retiring must be in, relative to terraform/; null: the repository's generations.lock.json. Only tests set it (config/valid/generations.lock.json), to plan a configuration with two generations (landing B11d)."
  type        = string
  default     = null
}

variable "teardown_until" {
  description = "Teardown of the stage (terraform/README.md, Teardown): a time in UTC (YYYY-MM-DDThh:mm:ssZ) at most 24 hours ahead. An apply with it writes it into the generation guard's input; until then, the destroy that follows may delete running BigBlueButton slots and the guard drops their termination hooks. null (the default): the guard refuses to delete a running slot."
  type        = string
  default     = null
  validation {
    condition     = var.teardown_until == null || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.teardown_until)) && can(formatdate("YYYY", var.teardown_until))
    error_message = "teardown_until: a time in UTC, YYYY-MM-DDThh:mm:ssZ (the guard also refuses one that has passed or is more than 24 hours ahead)."
  }
}

variable "eks_preview" {
  description = "The preview of platform eks (landing E02; -c eksPreview=true of the CDK app): with true a configuration with platform eks is planned, with its Network, Data, Registry, Cluster, Frontend, Media and Scaler layers (landings E02 to E06c); module.scaler (platform ecs) has no instance then, so plan, apply and destroy need no -target (landing F10; terraform/README.md, Platform eks preview). Landing E10 removes the guard. No effect with platform ecs."
  type        = bool
  default     = false
}
