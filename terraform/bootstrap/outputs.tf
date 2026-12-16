output "state_bucket" {
  description = "The bucket that holds the root module's state for this stage."
  value       = aws_s3_bucket.state.id
}

output "kms_key_arn" {
  description = "The key the state objects are encrypted with."
  value       = aws_kms_key.state.arn
}

output "backend_config" {
  description = "The content of config/<stage>.s3.tfbackend for `terraform -chdir=terraform init -backend-config=../config/<stage>.s3.tfbackend`; never committed."
  value       = <<-EOT
    bucket     = "${aws_s3_bucket.state.id}"
    key        = "scalable-bigbluebutton/${local.config.stage}.tfstate"
    region     = "${local.config.region}"
    kms_key_id = "${aws_kms_key.state.arn}"
  EOT
}
