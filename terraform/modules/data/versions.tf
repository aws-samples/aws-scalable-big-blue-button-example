terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.72.0"
    }
    # Ephemeral random_password only: the generated secrets are made in memory and never stored in the state.
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
  }
}
