output "errors" {
  description = "Every problem of the configuration, empty when it is valid (read by tools/config-parity.mjs)."
  value       = local.errors
}

output "config" {
  description = "The checked configuration, with its name as stage. Refused with every problem listed when it is invalid."
  value       = length(local.errors) == 0 ? merge(local.raw, { stage = var.name }) : null

  precondition {
    condition     = length(local.errors) == 0
    error_message = "config/${var.name}.json is invalid:\n  - ${join("\n  - ", local.errors)}"
  }

  # notBuiltYet() of cdk/lib/config.ts, which buildApp() throws before any stack: no module gets a configuration,
  # unless the preview of platform eks (landing E02) lets the Network, Data and Cluster layers have it.
  precondition {
    condition     = length(local.errors) > 0 || local.platform != "eks" || var.eks_preview
    error_message = "config/${var.name}.json: ${local.eks_not_built}"
  }
}

output "eks_addons" {
  description = "eks.lock.json: the add-ons of platform eks by name, each with its version (landing E02)."
  value       = { for k, a in local.eks_addons : k => a.version }

  precondition {
    condition     = length(local.eks_lock_errors) == 0
    error_message = "eks.lock.json is invalid:\n  - ${join("\n  - ", local.eks_lock_errors)}"
  }
}

output "recording_anywhere" {
  description = "Whether any deployed generation records: bbb.recording, or an entry of bbb.retiring with recording true (landing B11d; recordingAnywhere() of cdk/lib/config.ts). Before landing B11e the recording parts outside the hosts followed it; now they follow recording_services. Null when the configuration is invalid."
  value       = length(local.errors) == 0 ? local.recording_anywhere : null
}

output "recording_services" {
  description = "Whether the recording parts outside the hosts exist: recording_anywhere, or bbb.recordingsDeleted not true (landing B11e; recordingServices() of cdk/lib/config.ts). The network and data modules take it. Null when the configuration is invalid."
  value       = length(local.errors) == 0 ? local.recording_services : null
}

output "tags" {
  description = "The tags on every resource: project and stage set here, owner from the configuration (as in cdk/lib/app.ts)."
  value       = length(local.errors) == 0 ? { project = "scalable-bigbluebutton", stage = var.name, owner = local.raw.tags.owner } : null
}

output "eks_preview" {
  description = "The preview switch this module was called with, so that terraform/tests/config.tftest.hcl can read what the root module hands it (landing D1, F10 verification N1); nothing reads it."
  value       = var.eks_preview
}

output "images" {
  description = "images.lock.json: the shared upstream images by name (images), the host image sets (sets: name to upstream and images), every image by key with an image of a set as <set>/<key> (by_key), each pinned by digest, and the single upstream files."
  value       = { images = local.images.images, sets = local.image_sets, by_key = local.images_by_key, files = local.images.files }

  precondition {
    condition     = length(local.image_errors) == 0
    error_message = "images.lock.json is invalid:\n  - ${join("\n  - ", local.image_errors)}"
  }
}

output "generations" {
  description = "generations.lock.json (or the test fixture of generations_lock): the BigBlueButton generations, the host image set each runs and the hash of what each runs."
  value       = var.generations_lock == null ? local.generations.generations : jsondecode(file(var.generations_lock)).generations
}
