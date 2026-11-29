terraform {
  # >= 1.10 for S3-native state locking (use_lockfile), no DynamoDB table needed
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # Remote state: encrypted, versioned S3 bucket created by infra-aws/bootstrap.
  # The bucket name includes the AWS account id, so it is passed at init time:
  #   terraform init -backend-config="bucket=<state bucket>"
  backend "s3" {
    key          = "inventario/terraform.tfstate"
    region       = "us-east-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = "us-east-1"
}
