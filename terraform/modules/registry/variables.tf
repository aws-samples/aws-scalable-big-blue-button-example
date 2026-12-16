variable "config" {
  description = "The checked configuration of the stage (output config of modules/config): config/<stage>.json with its name as stage."
  type        = any
}

variable "images" {
  description = "Every image of images.lock.json by key, an image of a host image set as <set>/<key> (output images.by_key of modules/config), each with ref = name:tag@sha256:<digest>."
  type        = map(object({ ref = string }))
}

variable "tags" {
  description = "project, stage and owner (output tags of modules/config); the creation templates put them on the repositories they make."
  type        = map(string)
}
