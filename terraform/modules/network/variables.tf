variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "recording_services" {
  description = "Output recording_services of modules/config: true while any deployed generation records (bbb.recording or an entry of bbb.retiring with recording true; landing B11d) or bbb.recordingsDeleted is not true (landing B11e). The recording files security group exists exactly then."
  type        = bool
}
