// Golden AMI with BOTH apps installed: /home/ubuntu/inventario-api and /home/ubuntu/inventario-worker
// (plus /home/ubuntu/db/schema.sql for the one-time schema setup).
// The API and worker launch templates use the same AMI; their user-data only writes .env and starts PM2.
//
// Build (from the repo root):
//   git archive --format=tar.gz -o infra-aws/packer/app.tar.gz HEAD inventario-api inventario-worker db
//   cd infra-aws/packer && packer init . && packer build -var "git_commit=$(git rev-parse --short HEAD)" .
//
// The archive only contains files tracked by git, so a local .env or node_modules can never leak into the AMI.

packer {
  required_plugins {
    amazon = {
      version = ">= 1.2.8"
      source  = "github.com/hashicorp/amazon"
    }
  }
}

variable "app_archive" {
  type        = string
  description = "tar.gz with inventario-api/, inventario-worker/ and db/, produced by git archive"
  default     = "app.tar.gz"
}

variable "git_commit" {
  type        = string
  description = "Commit the AMI was built from (tag only, for traceability)"
  default     = "unknown"
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "node_major" {
  type        = string
  description = "Node.js major version (an LTS line)"
  default     = "24"
}

locals {
  timestamp = formatdate("YYYYMMDDhhmmss", timestamp())
}

source "amazon-ebs" "ubuntu" {
  // the name prefix must match the aws_ami filter in infra-aws/compute_ASG.tf
  ami_name      = "inventario-app-${local.timestamp}"
  instance_type = "t3.micro"
  region        = var.region

  source_ami_filter {
    filters = {
      name                = "ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*"
      root-device-type    = "ebs"
      virtualization-type = "hvm"
    }
    most_recent = true
    owners      = ["099720109477"] // Canonical, official Ubuntu
  }
  ssh_username = "ubuntu"

  tags = {
    Name      = "inventario-app"
    Project   = "inventario"
    GitCommit = var.git_commit
  }
}

build {
  name    = "inventario-app"
  sources = ["source.amazon-ebs.ubuntu"]

  // runtime: Node LTS, PM2, and the AWS CLI (the user-data reads secrets with `aws ssm get-parameter`)
  provisioner "shell" {
    inline = [
      "cloud-init status --wait || true", // wait for first-boot apt activity to release its lock
      "curl -fsSL https://deb.nodesource.com/setup_${var.node_major}.x | sudo -E bash -",
      "sudo apt-get install -y nodejs awscli",
      "sudo npm install -g pm2",
    ]
  }

  provisioner "file" {
    source      = var.app_archive
    destination = "/tmp/app.tar.gz"
  }

  // production dependencies only, exactly as pinned in each package-lock.json
  provisioner "shell" {
    inline = [
      "tar -xzf /tmp/app.tar.gz -C /home/ubuntu",
      "rm /tmp/app.tar.gz",
      "cd /home/ubuntu/inventario-api && npm ci --omit=dev",
      "cd /home/ubuntu/inventario-worker && npm ci --omit=dev",
      "sudo chown -R ubuntu:ubuntu /home/ubuntu/inventario-api /home/ubuntu/inventario-worker /home/ubuntu/db",
    ]
  }
}
