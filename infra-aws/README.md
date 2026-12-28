# infra-aws

> Part of the **[inventario_cache_aws](../README.md)** monorepo. It deploys [`inventario-api/`](../inventario-api) and [`inventario-worker/`](../inventario-worker).

This folder is the Terraform and Packer code for the whole AWS stack:

- a VPC
- the ALB with its WAF
- two Auto Scaling Groups (API and worker) running one shared **golden AMI**
- RDS PostgreSQL (primary and read replica)
- ElastiCache Redis
- SQS (main queue and DLQ)
- CloudWatch scaling alarms
- secrets in SSM Parameter Store

Terraform state lives in an encrypted, versioned **S3 bucket**. GitHub Actions deploys through **OIDC**, so no AWS keys are stored in GitHub.

---

## Table of contents

- [Visual demo](#visual-demo)
- [How it works](#how-it-works)
  - [Resource map](#resource-map)
  - [Secrets](#secrets)
  - [Remote state](#remote-state)
  - [Golden AMI and rollouts](#golden-ami-and-rollouts)
  - [CI/CD and AWS access](#cicd-and-aws-access)
- [Tech stack](#tech-stack)
- [Prerequisites](#prerequisites)
- [Getting started](#getting-started)
- [Usage examples](#usage-examples)
- [Project structure](#project-structure)
- [Roadmap](#roadmap)

---

## Visual demo

### What gets deployed

```mermaid
flowchart TB
    U([Internet]) --> WAF[WAF web ACL<br/>safelist · geo · rate limits] --> ALB[ALB :80]

    subgraph VPC[VPC 10.0.0.0/16 · us-east-1a / 1b]
        subgraph PUB[Public subnets]
            ALB
            API[API ASG 1–3<br/>t3.micro · :3000]
            WK[Worker ASG 1–5<br/>t3.micro]
        end
        subgraph PRIV[Private subnets]
            RDS[(RDS primary)] -. replication .-> REP[(Read replica)]
            REDIS[(ElastiCache Redis)]
        end
    end

    ALB --> API
    API --> REP & RDS & REDIS
    API --> Q[[SQS main queue]] --> WK
    Q -. 3 failures .-> DLQ[[SQS DLQ]]
    WK --> RDS & REDIS
    SSM[(SSM Parameter Store<br/>db_password · jwt_secret)] -. read at boot .-> API & WK
    CW[CloudWatch alarms<br/>queue depth] -. scale .-> WK
```

### How a change reaches production

```mermaid
flowchart LR
    PR[Pull request] --> CI{ci.yml<br/>tests · fmt · validate · plan}
    CI -- merge --> MAIN[push to main]
    MAIN --> D1[deploy.yml: ci.yml again]
    D1 --> APPROVE{{environment: production<br/>approval}}
    APPROVE --> PK[git archive → Packer<br/>new golden AMI]
    PK --> TF[terraform apply<br/>S3 state + lock]
    TF --> LT[launch templates → new AMI]
    LT --> IR[instance refresh<br/>new instance up, then old one down]
```

---

## How it works

### Resource map

| File | Resources |
|---|---|
| [`provider.tf`](provider.tf) | Terraform ≥ 1.10, AWS `~> 5.0`, random `~> 3.6`, **S3 backend** with native locking |
| [`variables.tf`](variables.tf) | `environment`, `ssh_public_key`, `ssh_allowed_cidrs`, `safelist_ips` (all optional) |
| [`network.tf`](network.tf) | VPC, internet gateway, 2 public and 2 private subnets, route table |
| [`security.tf`](security.tf) | Security groups. ALB: :80 from anywhere. EC2: :3000 from the ALB, and :22 only from `ssh_allowed_cidrs`. DB/cache: :5432 and :6379 from EC2 only. |
| [`compute_ASG.tf`](compute_ASG.tf) | AMI lookup, optional key pair, 2 launch templates with user-data, 2 ASGs with instance refresh, scaling policies, SQS alarms, ALB, target group, listener |
| [`database.tf`](database.tf) | RDS PostgreSQL 15 primary and read replica, Redis cluster, subnet groups |
| [`messaging.tf`](messaging.tf) | `inventario-inserciones-queue` (1-day retention, redrive after 3 receives) and `inventario-dlq-queue` (14 days) |
| [`ssm.tf`](ssm.tf) | Generated `random_password` secrets, and the SSM `SecureString` parameters that hold them |
| [`iam_role.tf`](iam_role.tf) | EC2 role: SQS, SSM read, and **Session Manager** access |
| [`waf.tf`](waf.tf) | Web ACL, IP safelist, and its **association with the ALB** |
| [`outputs.tf`](outputs.tf) | RDS, replica and Redis endpoints, queue URL. The ALB DNS name is output in `compute_ASG.tf`. |

WAF rules, in priority order:

1. Safelisted IPs are allowed.
2. Traffic from outside MX/US/CA/CO/AR/CL is blocked.
3. `/api/auth/(login|registro)` is blocked above 100 requests per 5 minutes per IP.
4. Every path is limited to 500 requests per 5 minutes per IP. This rule only **counts** in `staging` and **blocks** in `prod`.

### Secrets

No secret is written in the code:

1. `random_password` generates the RDS master password (40 characters) and the JWT secret (64 characters). They are alphanumeric so they are safe in an unquoted `.env`.
2. Terraform sets the password on RDS and stores both values as `SecureString` parameters, `/inventario/api/db_password` and `/inventario/api/jwt_secret`.
3. At boot, each instance's user-data runs `aws ssm get-parameter --with-decryption` and writes `.env` with mode `600`, owned by `ubuntu`.

The values also live in the Terraform **state**, which is why the state is kept only in the encrypted, private, TLS-only S3 bucket and never in git.

To rotate a secret, run `terraform apply -replace=random_password.jwt_secret` (or `db_master`), then let an instance refresh restart the apps. **Rotating `db_master` changes the RDS password immediately**, and running instances lose access until they are replaced.

### Remote state

- [`bootstrap/`](bootstrap) creates the bucket `inventario-tfstate-<account-id>`. The bucket has versioning, AES-256 encryption, all public access blocked, a TLS-only policy, and `prevent_destroy`.
- The main config stores its state at `inventario/terraform.tfstate`, with `use_lockfile = true`. That's S3-native locking, so no DynamoDB table is needed.
- The bucket name contains the account id, so it is passed at init time:

```bash
terraform init -backend-config="bucket=inventario-tfstate-<account-id>"
```

### Golden AMI and rollouts

[`packer/app.pkr.hcl`](packer/app.pkr.hcl) builds `inventario-app-<timestamp>`:

- Starts from Ubuntu 22.04 and installs Node 24 LTS, PM2 and the AWS CLI.
- Installs **both** apps from a `git archive` of the repo with `npm ci --omit=dev`. Only git-tracked files are included, so a local `.env` or `node_modules` can never end up in an image.
- Tags the image with the commit it was built from.

Both launch templates use the newest `inventario-app-*` AMI, and their user-data only writes `.env` and starts PM2.

The ASGs reference the template's **explicit latest version**, not `$Latest`. A new AMI therefore changes the ASG resource, and its **instance refresh** rolls the instances:

- `min_healthy_percentage = 100` and `max_healthy_percentage = 200`: the new instance starts and must pass the health check before the old one stops. With a single instance, that means no downtime.
- The API ASG uses **ELB health checks**, so an instance only counts as healthy when `/ping` (Postgres + Redis) passes.
- `desired_capacity` is ignored after creation, so `terraform apply` never undoes what the scaling policies did.

### CI/CD and AWS access

| Workflow | Trigger | Jobs |
|---|---|---|
| [`ci.yml`](../.github/workflows/ci.yml) | every pull request; also called by `deploy.yml` | API tests, worker tests, `terraform fmt -check` and `validate` (main and bootstrap), `packer validate`, and `terraform plan` once the plan role exists |
| [`deploy.yml`](../.github/workflows/deploy.yml) | push to `main` touching app, infra or workflow files (not `*.md`), or a manual run | `ci.yml`, then in the `production` environment: `git archive` → `packer build` → `terraform apply` |

The workflows authenticate with **GitHub OIDC**. Bootstrap creates two roles, and each trusts only specific tokens from `alejandro-araujo-orellana/inventario_cache_aws`:

| Role | Who can assume it | Permissions |
|---|---|---|
| `inventario-gha-plan` | `pull_request` runs | `ReadOnlyAccess` plus read/write on the state bucket |
| `inventario-gha-deploy` | jobs running in the `production` environment | `AdministratorAccess`; narrowing it is on the [Roadmap](#roadmap) |

---

## Tech stack

| Tool | Use |
|---|---|
| Terraform 1.14 (≥ 1.10) | Infrastructure as code, S3 backend with native locking |
| AWS provider 5.x, random 3.x | Resources, generated secrets |
| Packer + `amazon` plugin | Golden AMI with both apps |
| GitHub Actions | CI (tests, validate, plan) and CD (AMI and apply) |
| AWS | VPC, ALB, WAFv2, EC2 Auto Scaling, RDS PostgreSQL, ElastiCache Redis, SQS, SSM Parameter Store, CloudWatch, IAM (OIDC) |

---

## Prerequisites

- An **AWS account**, and admin credentials **for the one-time bootstrap only**
- **Terraform ≥ 1.10.** In this setup it's installed in WSL: 1.14.8.
- **Packer**, only to build AMIs locally. CI installs it on its own.
- **AWS CLI v2**, for Session Manager and checks
- **A GitHub repository:** `alejandro-araujo-orellana/inventario_cache_aws`. You need admin access to create the environment and variables.

---

## Getting started

First-time setup, in order.

**1. Bootstrap the state bucket and the CI roles** (local state, admin credentials)

```bash
cd infra-aws/bootstrap
terraform init
terraform apply
# Outputs: TF_STATE_BUCKET, AWS_PLAN_ROLE_ARN, AWS_DEPLOY_ROLE_ARN
```

Keep `bootstrap/terraform.tfstate` somewhere safe. It is gitignored and holds no secrets, but without it you would have to `terraform import` the bucket and roles to change them.

**2. Configure GitHub** (Settings of the repository)

- **Environments → New environment `production`.** Add yourself as a *required reviewer*, so every deploy waits for approval.
- **Secrets and variables → Actions → Variables:**

| Variable | Required | Value |
|---|---|---|
| `TF_STATE_BUCKET` | yes | bootstrap output |
| `AWS_DEPLOY_ROLE_ARN` | yes | bootstrap output |
| `AWS_PLAN_ROLE_ARN` | for PR plans | bootstrap output |
| `ENVIRONMENT` | no | `staging` (default) or `prod`. Switches the WAF rate limit from COUNT to BLOCK. |
| `SSH_PUBLIC_KEY` | no | contents of a `.pub` key. Empty = no key pair. |
| `SSH_ALLOWED_CIDRS` | no | JSON list, e.g. `["203.0.113.7/32"]`. Empty = port 22 closed. |
| `WAF_SAFELIST_IPS` | no | JSON list of CIDRs that skip the WAF |

**3. First deploy.** Merge to `main`, or run **Actions → Deploy → Run workflow**. The job builds the first AMI and then creates everything. RDS creation alone takes about 10–15 minutes.

**4. Create the schema and the first admin.** Do this once, from an API instance, because RDS is only reachable inside the VPC. The AMI includes `db/schema.sql` at `/home/ubuntu/db/schema.sql`.

```bash
aws ssm start-session --target <api-instance-id>
# on the instance:
sudo apt-get install -y postgresql-client          # psql isn't part of the AMI
sudo -iu ubuntu
set -a; . ~/inventario-api/.env; set +a           # loads DB_WRITE_HOST, DB_PASSWORD, ...
PGPASSWORD="$DB_PASSWORD" psql "host=$DB_WRITE_HOST user=$DB_USER dbname=$DB_NAME sslmode=require" -f ~/db/schema.sql
cd ~/inventario-api
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' npm run crear-admin
```

---

## Usage examples

**Plan and apply from your machine.** Uses your own AWS credentials and the same remote state as CI.

```bash
cd infra-aws
cp terraform.tfvars.example terraform.tfvars    # optional overrides, gitignored
terraform init -backend-config="bucket=inventario-tfstate-<account-id>"
terraform plan
terraform apply
```

**Build an AMI locally** (from the repo root)

```bash
git archive --format=tar.gz -o infra-aws/packer/app.tar.gz HEAD inventario-api inventario-worker db
cd infra-aws/packer && packer init . && packer build -var "git_commit=$(git rev-parse --short HEAD)" .
```

**Open a shell on an instance without SSH**

```bash
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names inventario-asg worker-asg \
  --query "AutoScalingGroups[].Instances[].InstanceId" --output text
aws ssm start-session --target i-0123456789abcdef0
```

**Read a generated secret** (for example, to connect with a SQL client through a tunnel)

```bash
aws ssm get-parameter --name /inventario/api/db_password --with-decryption --query Parameter.Value --output text
```

**Inspect failed messages**

```bash
aws sqs receive-message --queue-url "$(terraform output -raw sqs_queue_url | sed 's/inserciones/dlq/')" --max-number-of-messages 10
```

**Roll back a bad deploy**

- Revert the commit on `main`. The deploy builds an AMI from the previous code and rolls the instances.
- If the state itself was damaged, restore an earlier version of `inventario/terraform.tfstate` from the bucket's version history.

**Tear down** (RDS has `skip_final_snapshot = true`, so **its data is lost**)

```bash
terraform destroy
```

---

## Project structure

```
infra-aws/
├── provider.tf               # versions + S3 backend (bucket via -backend-config)
├── variables.tf              # environment, ssh_public_key, ssh_allowed_cidrs, safelist_ips
├── network.tf                # VPC, subnets, IGW, routes
├── security.tf               # security groups (SSH only from allowed CIDRs)
├── compute_ASG.tf            # AMI lookup, launch templates + user-data, ASGs, scaling, ALB
├── database.tf               # RDS primary + replica, ElastiCache Redis
├── messaging.tf              # SQS queue + DLQ
├── ssm.tf                    # random_password secrets → SSM SecureString
├── iam_role.tf               # EC2 instance role (SQS, SSM, Session Manager)
├── waf.tf                    # WAF web ACL + ALB association
├── outputs.tf
├── terraform.tfvars.example  # template for local overrides (terraform.tfvars is gitignored)
├── .terraform.lock.hcl       # pinned provider versions (committed)
├── bootstrap/
│   ├── main.tf               # state bucket + GitHub OIDC provider + plan/deploy roles
│   └── .terraform.lock.hcl
└── packer/
    └── app.pkr.hcl           # golden AMI with the API and the worker
```

---

## Roadmap

**Security**
- [ ] Narrow `inventario-gha-deploy` from `AdministratorAccess` to the services this config manages.
- [ ] HTTPS on the ALB: an ACM certificate, a 443 listener, and a redirect from 80.
- [ ] Move the EC2 instances to private subnets (behind the ALB), with VPC endpoints for SQS and SSM or a NAT gateway. Today they get public IPs, although their security group only admits the ALB.
- [ ] Turn on Redis AUTH and in-transit encryption. Today any host in `ec2_sg` can reach Redis without credentials.
- [ ] Keep the DB password out of state with write-only arguments (`password_wo`, Terraform ≥ 1.11), or with RDS-managed secrets in Secrets Manager.

**Reliability**
- [ ] RDS: `deletion_protection`, a final snapshot, longer backup retention, and Multi-AZ for production.
- [ ] Add a CloudWatch alarm on DLQ depth and on ALB 5xx responses.
- [ ] Apply the schema automatically, with a migration tool run as a deploy step.

**Environments & cost**
- [ ] Real staging and prod side by side. Resource names (`inventario-db`, `inventario-asg`, ...) are fixed today, so only one copy fits per account and region. Prefix them with `var.environment` and use one state key per environment.
- [ ] Deregister old `inventario-app-*` AMIs and their snapshots. Each deploy adds one.
- [ ] Move the base image to Ubuntu 24.04. Standard support for 22.04 ends in April 2027.
