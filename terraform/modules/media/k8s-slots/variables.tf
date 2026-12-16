variable "config" {
  description = "The checked configuration of a stage with platform eks (modules/config)."
  type        = any
}

variable "generation" {
  description = "The generation gN whose slots this builds: bbb.generation or one of bbb.retiring."
  type        = string
}

variable "recording" {
  description = "Whether the generation records: bbb.recording for bbb.generation, its own entry's value for one of bbb.retiring."
  type        = bool
}

variable "images" {
  description = "The image reference of each host image key of the generation's set (the Registry layer's reference, by digest)."
  type        = map(string)
}

variable "upstream_files" {
  description = "The single upstream files of images.lock.json by key, fetched and checked by the root module (scalelite_post_publish.rb)."
  type        = map(string)
}

variable "target_groups" {
  description = "Per slot gN-k its two target groups (type ip, HTTPS 8443): public and internal."
  type        = map(object({ public = string, internal = string }))
}

variable "secret_arns" {
  description = "The ARN of each secret the slot containers read, by the names of SlotSecret (cdk/lib/bbb-slot-generation.ts)."
  type        = object({ bbb = string, postgres = string, hasura = string, livekit = string, livekitKeys = string, turn = string, defaultPresentation = string })
}

variable "file_system_id" {
  description = "The stage's EFS file system."
  type        = string
}

variable "access_points" {
  description = "The access points the recordings container mounts: spool, and handoff with recording.offHost (null otherwise)."
  type        = object({ spool = string, handoff = optional(string) })
}
