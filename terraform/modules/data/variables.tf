variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "network" {
  description = "The outputs of modules/network: vpc_id, availability_zones, isolated_subnet_ids, security_group_ids, ports."
  type = object({
    vpc_id              = string
    availability_zones  = list(string)
    isolated_subnet_ids = list(string)
    security_group_ids  = map(string)
    ports               = map(number)
  })
}

variable "recording_services" {
  description = "Output recording_services of modules/config: true while any deployed generation records (bbb.recording or an entry of bbb.retiring with recording true; landing B11d) or bbb.recordingsDeleted is not true (landing B11e). The recording files access point /recordings/unpublished exists exactly then."
  type        = bool
}
