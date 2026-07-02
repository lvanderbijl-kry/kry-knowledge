locals {
  default_tags = {
    "kry:terraform" = true
    "kry:env"       = terraform.workspace
    "kry:service"   = local.service_name
  }
}

terraform {
  required_version = "~> 1.3"

  backend "s3" {
    bucket               = "terraform-services.kry.pet"
    key                  = "service.tfstate"
    workspace_key_prefix = "knowledge-service"
    region               = "eu-west-1"
    encrypt              = true
    dynamodb_table       = "terraform_lock"
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  alias  = "main"
  region = "eu-west-1"
  default_tags {
    tags = local.default_tags
  }
}

provider "aws" {
  default_tags {
    tags = local.default_tags
  }

  region = module.environment.environment.vpc.region
  assume_role {
    role_arn = var.role_arn
  }
}
