terraform {
  backend "s3" {
    bucket         = "terraform-services.kry.pet"
    key            = "knowledge-service/shared.tfstate"
    region         = "eu-west-1"
    encrypt        = true
    dynamodb_table = "terraform_lock"
  }
}

provider "aws" {
  default_tags {
    tags = {
      "kry:terraform" = true
      "kry:env"       = "kry-main"
      "kry:service"   = "knowledge-service"
    }
  }
  region = "eu-west-1"
}
