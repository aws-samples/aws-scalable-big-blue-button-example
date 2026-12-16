variable "config" {
  description = "The stage whose state bucket this creates: config/<config>.json, as for the root module."
  type        = string
}

variable "config_dir" {
  description = "The directory of <config>.json, relative to terraform/bootstrap/. Only tests set it."
  type        = string
  default     = "../../config"
}

variable "deploy_role_arn" {
  description = "The IAM role that runs terraform for this stage: the only principal that may read or write the state objects and use the state key."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]{1,512}$", var.deploy_role_arn))
    error_message = "deploy_role_arn must be an IAM role ARN like arn:aws:iam::123456789012:role/deploy."
  }
}
