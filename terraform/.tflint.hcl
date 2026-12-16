# tflint 0.66.0, for every directory under terraform/:
#   tflint --chdir=terraform --recursive --config="$PWD/terraform/.tflint.hcl"
# The AWS rules run without deep checking, which would call AWS. CI installs the plugin from its release by SHA-256
# (.gitlab-ci.yml job terraform); `tflint --init` fetches the same version.

config {
  call_module_type = "local"
}

plugin "terraform" {
  enabled = true
  preset  = "all"
}

# The two root modules (terraform/, terraform/bootstrap/) pin Terraform; the child modules run only under them.
rule "terraform_required_version" {
  enabled = false
}

# modules/scaler has one output, for a test only (no later layer takes any), so it has no outputs.tf, which this rule asks for.
rule "terraform_standard_module_structure" {
  enabled = false
}

plugin "aws" {
  enabled = true
  version = "0.50.0"
  source  = "github.com/terraform-linters/tflint-ruleset-aws"
}
