# inventario_cache_aws

An inventory management system on AWS, kept in one monorepo:

- a REST API that reads through a Redis cache and an RDS read replica
- a worker that applies every write from an SQS queue in transactions
- the Terraform and Packer code that deploys both

| Folder | What it is | Docs |
|---|---|---|
| [`inventario-api/`](inventario-api) | Express 5 REST API: JWT auth and roles, validation, cache-aside reads, enqueues writes to SQS | [README](inventario-api/README.md) |
| [`inventario-worker/`](inventario-worker) | SQS consumer: product inserts and updates, transactional stock movements, cache invalidation, DLQ handling | [README](inventario-worker/README.md) |
| [`infra-aws/`](infra-aws) | Terraform (VPC, ALB + WAF, ASGs, RDS, Redis, SQS, SSM) and the Packer golden AMI; remote state; OIDC CI roles | [README](infra-aws/README.md) |
| [`db/`](db) | `schema.sql`: tables, indexes and the two roles | — |
| [`.github/workflows/`](.github/workflows) | `ci.yml` (every PR) and `deploy.yml` (`main` → AMI → apply) | [CI/CD](infra-aws/README.md#cicd-and-aws-access) |

```mermaid
flowchart LR
    C([Client]) --> WAF[WAF] --> ALB[ALB] --> API[inventario-api]
    API -- reads --> R[(Redis)] & REP[(RDS replica)]
    API -- writes --> Q[[SQS]] --> W[inventario-worker]
    W -- transactions --> DB[(RDS primary)]
    W -- DEL cache key --> R
    DB -. replication .-> REP
```

## Why one repository

The three parts change together:

- the message format between the API and the worker
- the database schema
- the Redis key format
- a single Terraform setup that deploys both apps from one AMI

With one repo, a change to any of them is a single commit and a single pull request, and CI tests it as one unit.

The API's and the worker's histories were both preserved:

- **API:** its history continues in place. `git log --follow -- inventario-api/<file>` follows each file across the move into `inventario-api/`.
- **Worker:** it was merged in with `git subtree`. Its original commits are the second parent of the import merge, so `git log 524929d^2` lists them. In those commits the files are still at the root paths, so `git log -- inventario-worker` only shows the commits made after the import.

## Quick start (local)

```bash
docker-compose up -d                          # Postgres (schema applied on first start) + Redis

cd inventario-api && cp .env.example .env && npm install
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='a-long-password-here' npm run crear-admin
npm run dev

# second terminal
cd inventario-worker && cp .env.example .env && npm install && npm start
```

Both apps need a real SQS queue URL and AWS credentials in their `.env`. The details are in each README.

## Tests

```bash
cd inventario-api    && npm test
cd inventario-worker && npm test
```

The tests need no database, Redis or AWS. They also run on every pull request, together with `terraform fmt/validate`, `packer validate` and, once AWS access is configured, `terraform plan`.

## Deploying

The first time, follow the [infra-aws getting started](infra-aws/README.md#getting-started) steps: a one-time bootstrap of the state bucket and CI roles, then the GitHub environment and variables. After that, every merge to `main` that touches code or infra runs these steps, gated by a manual approval:

1. Tests.
2. Build a new golden AMI.
3. `terraform apply`.
4. A rolling instance refresh.

## Repository conventions

- **Never commit** `.env` files, `*.tfstate*`, `*.tfvars` or database dumps. They are all in [`.gitignore`](.gitignore). The `*.example` files are the templates.
- Line endings are forced to LF ([`.gitattributes`](.gitattributes)), because everything runs on Linux.
- If you change the API–worker message format, change both validators in the same pull request: `inventario-api/middlewares/validaciones.js` and `inventario-worker/handlers.js`.
