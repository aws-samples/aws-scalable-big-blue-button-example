# Mock values for the AWS provider in terraform test (mock_provider "aws" { source = "./tests/mocks" }).
# A mock id or ARN is otherwise a random string; the provider checks some references for the form of an ARN, and each
# ARN another resource reads must name one resource. No value here is a secret: the Valkey AUTH token and the LiveKit
# API secret a test run reads back are this fixed text.

mock_resource "aws_kms_key" {
  defaults = {
    arn = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
  }
}

mock_resource "aws_iam_role" {
  defaults = {
    arn = "arn:aws:iam::123456789012:role/mock-flow-log"
  }
}

mock_resource "aws_cloudwatch_log_group" {
  defaults = {
    arn = "arn:aws:logs:eu-central-1:123456789012:log-group:mock-flow-log"
  }
}

override_resource {
  target = module.data.aws_cloudwatch_log_group.this["database"]
  values = {
    arn = "arn:aws:logs:eu-central-1:123456789012:log-group:mock-database"
  }
}

# RDS creates the admin secret with the cluster (manage_master_user_password); the writer endpoint is the host of the
# applications' DATABASE_URL.
mock_resource "aws_rds_cluster" {
  defaults = {
    endpoint = "mock.cluster-mock.eu-central-1.rds.amazonaws.com"
    master_user_secret = [{
      kms_key_id    = "arn:aws:kms:eu-central-1:123456789012:key/00000000-0000-0000-0000-000000000000"
      secret_arn    = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:rds!cluster-mock"
      secret_status = "active"
    }]
  }
}

mock_ephemeral "aws_secretsmanager_secret_version" {
  defaults = {
    # checkov:skip=CKV_SECRET_6:A fixed test text the mock returns for every stored secret a test run reads back; it is no secret and no AWS ever sees it.
    secret_string = "mock-token-of-terraform-tests-only"
  }
}

# The creation role of the registry layer has an ARN of its own, so that no ARN names two roles.
override_resource {
  target = module.registry.aws_iam_role.creation_template
  values = {
    arn = "arn:aws:iam::123456789012:role/mock-ecr-create"
  }
}

# What the launch templates, listeners and Auto Scaling groups take must have the form of an ARN. Where a
# test tells two resources of a type apart, its file gives each an ARN of its own (tests/media.tftest.hcl).
# Platform eks (landing E04): the applier's input names the private endpoint and the certificate authority.
mock_resource "aws_eks_cluster" {
  defaults = {
    endpoint              = "https://MOCK0000000000000000000000000000.gr7.eu-central-1.eks.amazonaws.com"
    certificate_authority = [{ data = "TU9DSyBDQQ==" }]
  }
}

mock_resource "aws_iam_instance_profile" {
  defaults = {
    arn = "arn:aws:iam::123456789012:instance-profile/mock"
  }
}

mock_resource "aws_lb" {
  defaults = {
    arn      = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:loadbalancer/net/mock/0000000000000000"
    dns_name = "mock-0000000000000000.elb.eu-central-1.amazonaws.com"
    zone_id  = "Z3F0SRJ5LGBH90"
  }
}

mock_resource "aws_lb_target_group" {
  defaults = {
    arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/mock/0000000000000000"
  }
}

# ACM returns one validation record per name; the TURN certificate has one name.
mock_resource "aws_acm_certificate" {
  defaults = {
    arn = "arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    domain_validation_options = [{
      domain_name           = "turn.conference.example.com"
      resource_record_name  = "_mock.turn.conference.example.com."
      resource_record_type  = "CNAME"
      resource_record_value = "_mock.acm-validations.aws."
    }]
  }
}

# An Auto Scaling group takes only a launch template id of the form lt-<hex>.
mock_resource "aws_launch_template" {
  defaults = {
    id = "lt-00000000000000000"
  }
}

# A listener rule and a listener certificate take only a listener ARN.
mock_resource "aws_lb_listener" {
  defaults = {
    arn = "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/mock/0000000000000000/0000000000000000"
  }
}

# The deploy helpers answer with their result (automation/src/lifecycle.ts): per database role the version of its
# secret (db-users), the SMTP key's version (smtp-password). Every helper call of a test gets this fixed answer.
mock_resource "aws_lambda_invocation" {
  defaults = {
    result = "{\"physicalId\":\"mock\",\"data\":{\"greenlight\":\"mock-version-greenlight\",\"scalelite\":\"mock-version-scalelite\",\"CredentialsVersion\":\"mock-version-smtp\"}}"
  }
}

# SES answers with three Easy DKIM tokens; Aurora with its writer endpoint.
mock_resource "aws_sesv2_email_identity" {
  defaults = {
    dkim_signing_attributes = { tokens = ["mockdkim1", "mockdkim2", "mockdkim3"] }
  }
}

# A web ACL association takes only a web ACL ARN (config waf).
mock_resource "aws_wafv2_web_acl" {
  defaults = {
    arn = "arn:aws:wafv2:eu-central-1:123456789012:regional/webacl/mock/00000000-0000-0000-0000-000000000000"
  }
}

# The recording worker (landing S1-06c): its event targets and permissions check the ARNs they name.
mock_resource "aws_lambda_function" {
  defaults = {
    arn = "arn:aws:lambda:eu-central-1:123456789012:function:mock"
  }
}

mock_resource "aws_cloudwatch_event_rule" {
  defaults = {
    arn = "arn:aws:events:eu-central-1:123456789012:rule/mock"
  }
}

mock_resource "aws_sqs_queue" {
  defaults = {
    arn = "arn:aws:sqs:eu-central-1:123456789012:mock.fifo"
    url = "https://sqs.eu-central-1.amazonaws.com/123456789012/mock.fifo"
  }
}
