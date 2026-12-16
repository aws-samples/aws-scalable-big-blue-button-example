variable "name" {
  description = "The configuration's name: config/<name>.json, the stage, like -c config=<name> of the CDK app."
  type        = string
}

variable "config_dir" {
  description = "The directory that holds <name>.json; the repository's config/ unless a test reads a fixture."
  type        = string
}

variable "generations_lock" {
  description = "The generations lock file bbb.generation and bbb.retiring must be in; null: the repository's generations.lock.json. Only tests set it (config/valid/generations.lock.json)."
  type        = string
  default     = null
}

variable "image_lock_dir" {
  description = "A directory holding images.lock.json and generations.lock.json whose image checks run instead of the repository's; null: the repository. Only tools/config-parity.mjs sets it, with fixtures of a broken lock."
  type        = string
  default     = null
}

variable "eks_preview" {
  description = "The preview of platform eks (eksPreview of the CDK app, landing E02): true lets output config through with platform eks, for a plan of its seven layers (landings E02 to E06c; module.scaler of platform ecs has no instance with eks since landing F10). No effect with platform ecs."
  type        = bool
  default     = false
}

variable "eks_lock_dir" {
  description = "A directory holding eks.lock.json and eks.lock.schema.json whose checks run instead of the repository's; null: the repository. Only tools/config-parity.mjs sets it, with fixtures of a broken lock."
  type        = string
  default     = null
}
