terraform {
  # Terraform 1.17.x (Terraform only, OpenTofu not supported); CI runs 1.17.2.
  required_version = "~> 1.17.2"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.72.0"
    }
    # The single upstream files of images.lock.json (scalelite_post_publish.rb), fetched at plan.
    http = {
      source  = "hashicorp/http"
      version = "3.6.3"
    }
  }

  # One state per stage in the bucket of terraform/bootstrap, locked by S3 itself (no DynamoDB table). The rest
  # (bucket, key, region, kms_key_id) comes from a file of the stage that is never committed:
  #   terraform -chdir=terraform init -backend-config=../config/<stage>.s3.tfbackend
  # See config/example.s3.tfbackend.example. Checks run with `init -backend=false` and touch no backend.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}
