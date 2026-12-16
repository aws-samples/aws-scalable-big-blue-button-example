terraform {
  required_version = "~> 1.17.2"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.72.0"
    }
  }

  # No backend: this module creates the bucket the root module's state lives in, so its own small state stays local
  # (terraform/bootstrap/terraform.tfstate, git-ignored). It holds names and ARNs, no secret.
}
