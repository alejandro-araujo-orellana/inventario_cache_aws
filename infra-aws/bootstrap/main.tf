# One-time bootstrap, applied by hand with LOCAL state (it creates what the main config's backend needs):
#   1. the S3 bucket that stores the main config's Terraform state (versioned, encrypted, private)
#   2. the GitHub OIDC provider and two IAM roles for GitHub Actions, so CI needs no long-lived AWS keys
#
#   cd infra-aws/bootstrap && terraform init && terraform apply
#
# Its own state (terraform.tfstate here) holds no secrets, but keep it: it is gitignored like every state file.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source = "hashicorp/aws"
      # >= 5.81: thumbprint_list is optional for the GitHub OIDC provider
      version = "~> 5.81"
    }
  }
}

provider "aws" {
  region = var.region
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "github_repository" {
  description = "owner/name of the monorepo allowed to assume the CI roles"
  type        = string
  default     = "alejandro-araujo-orellana/inventario_cache_aws"
}

variable "github_environment" {
  description = "GitHub Actions environment whose jobs may deploy (protect it with required reviewers)"
  type        = string
  default     = "production"
}

data "aws_caller_identity" "current" {}

locals {
  state_bucket = "inventario-tfstate-${data.aws_caller_identity.current.account_id}"
  oidc_host    = "token.actions.githubusercontent.com"
}

# ---------------------------------------------------------------- state bucket

resource "aws_s3_bucket" "tfstate" {
  bucket = local.state_bucket

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  versioning_configuration {
    status = "Enabled" # every state write is kept: a bad apply can be rolled back
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "tfstate" {
  bucket                  = aws_s3_bucket.tfstate.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_policy" "tfstate_tls_only" {
  bucket = aws_s3_bucket.tfstate.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.tfstate.arn, "${aws_s3_bucket.tfstate.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.tfstate]
}

# ---------------------------------------------------------------- GitHub Actions OIDC

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://${local.oidc_host}"
  client_id_list = ["sts.amazonaws.com"]
}

# trust policy limited to this repository and to a specific "sub" claim
data "aws_iam_policy_document" "trust" {
  for_each = {
    plan   = "repo:${var.github_repository}:pull_request"
    deploy = "repo:${var.github_repository}:environment:${var.github_environment}"
  }

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:sub"
      values   = [each.value]
    }
  }
}

# read-only role for `terraform plan` on pull requests
resource "aws_iam_role" "plan" {
  name               = "inventario-gha-plan"
  assume_role_policy = data.aws_iam_policy_document.trust["plan"].json
}

resource "aws_iam_role_policy_attachment" "plan_readonly" {
  role       = aws_iam_role.plan.name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

# deploy role: Packer build + terraform apply. Only jobs running in the protected GitHub environment can assume it.
# AdministratorAccess because the main config manages IAM, VPC, RDS, WAF...; narrowing it is on the roadmap.
resource "aws_iam_role" "deploy" {
  name               = "inventario-gha-deploy"
  assume_role_policy = data.aws_iam_policy_document.trust["deploy"].json
}

resource "aws_iam_role_policy_attachment" "deploy_admin" {
  role       = aws_iam_role.deploy.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}

# both roles read and write the state bucket (plan needs it to read state)
data "aws_iam_policy_document" "state_access" {
  statement {
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.tfstate.arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.tfstate.arn}/*"]
  }
}

resource "aws_iam_role_policy" "plan_state" {
  name   = "terraform-state"
  role   = aws_iam_role.plan.id
  policy = data.aws_iam_policy_document.state_access.json
}

# ---------------------------------------------------------------- outputs → GitHub repository variables

output "TF_STATE_BUCKET" {
  value = aws_s3_bucket.tfstate.bucket
}

output "AWS_PLAN_ROLE_ARN" {
  value = aws_iam_role.plan.arn
}

output "AWS_DEPLOY_ROLE_ARN" {
  value = aws_iam_role.deploy.arn
}
