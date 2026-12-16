# owner-order: 2026-12-04 ('mach alles. automatisch. braucht kein Wort nicht. ist alles Test', stage proof PE2; landing F10)
# regression: F10 verification N2 (landing D1)
# The Scaler call of the root module before landing F10, without count, so that its resources sit at module.scaler.*
# as in the state of an ECS stage deployed before F10. Only terraform/tests/scaler-moved.tftest.hcl uses it.

terraform {
  required_providers {
    # tflint-ignore: terraform_unused_required_providers # without it terraform test gives the module the real provider, not the mock
    aws = {
      source  = "hashicorp/aws"
      version = "6.72.0"
    }
  }
}

variable "config" {
  description = "The checked configuration (modules/config output config)."
  type        = any
}

variable "recording_services" {
  description = "modules/config output recording_services."
  type        = bool
}

variable "network" {
  description = "The network layer's outputs the Scaler layer reads."
  type        = any
}

variable "data" {
  description = "The data layer's outputs the Scaler layer reads."
  type        = any
}

variable "frontend" {
  description = "The frontend layer's outputs the Scaler layer reads."
  type        = any
}

variable "media" {
  description = "The media layer's outputs the Scaler layer reads."
  type        = any
}

module "scaler" {
  source             = "../../../modules/scaler"
  config             = var.config
  recording_services = var.recording_services
  network            = var.network
  data               = var.data
  frontend           = var.frontend
  media              = var.media
}

output "log_group_ids" {
  description = "The ids of the Scaler functions' log groups, by function."
  value       = module.scaler.log_group_ids
}
