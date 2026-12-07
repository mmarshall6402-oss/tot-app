terraform {
  required_version = ">= 1.6"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 5.80" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }
  # Use remote state for anything real:
  # backend "s3" { bucket = "...", key = "tot/email-lambda.tfstate", region = "us-east-1", use_lockfile = true }
}

provider "aws" {
  region = var.region
  default_tags { tags = { Project = "tot", Component = "daily-email" } }
}
