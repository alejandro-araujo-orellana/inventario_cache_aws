# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Monorepo (`github.com/alejandro-araujo-orellana/inventario_cache_aws`) for an inventory management system:

- **`inventario-api/`** — Express 5 REST API (Node.js)
- **`inventario-worker/`** — AWS SQS message consumer (Node.js); imported with history via `git subtree`
- **`infra-aws/`** — Terraform (main config, `bootstrap/` for state bucket + CI roles) and Packer (`packer/app.pkr.hcl`)
- **`db/schema.sql`** — database schema + the two roles (no user data)
- **`.github/workflows/`** — `ci.yml` (PRs) and `deploy.yml` (main → AMI → apply)

## Development Commands

### Local development (PostgreSQL + Redis via Docker)
```bash
docker-compose up -d     # applies db/schema.sql on the first start of an empty volume
```

### API server
```bash
cd inventario-api
npm install
ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run crear-admin   # first admin (public signup only creates cajeros)
npm run dev       # nodemon auto-reload
npm start         # production
```

### Worker
```bash
cd inventario-worker
npm install
npm start         # node index.js
```

### Tests (both projects, no DB/Redis/AWS needed)
```bash
node --test       # or npm test; npm via cmd.exe fails on \\wsl.localhost UNC paths, call node directly
```

### Infrastructure
Terraform is installed inside WSL (not on Windows): run it with `wsl.exe --cd ~/inventario_cache_aws/infra-aws -e terraform ...`.
```bash
cd infra-aws
terraform fmt -recursive                       # CI enforces fmt
terraform init -backend=false && terraform validate   # offline check
terraform init -backend-config="bucket=inventario-tfstate-<account-id>"   # real runs (S3 state)
terraform plan
```
First-time setup (bootstrap → GitHub environment/variables → first deploy) is in `infra-aws/README.md`.

### AMI build (Packer) — normally done by `deploy.yml`
```bash
git archive --format=tar.gz -o infra-aws/packer/app.tar.gz HEAD inventario-api inventario-worker db
cd infra-aws/packer && packer init . && packer build .
```

## Architecture

### Request flow
```
Client → WAF → ALB (port 80) → API Auto Scaling Group (port 3000)
  ↓
Express API
  ├── PostgreSQL write pool → RDS primary (registration only)
  ├── PostgreSQL read pool  → RDS read replica
  ├── Redis cache (ElastiCache, 1-hour TTL)
  └── SQS producer → inventario-inserciones-queue
                          ↓
                    inventario-worker → PostgreSQL write pool (transactions)
                                      └── Redis DEL producto:<sku> after each write
```

### API routes
| Method | Path | Auth | Notes |
|--------|------|------|-------|
| POST | `/api/auth/registro` | optional | bcrypt; public signups are always cajero (rol 2), other roles need an admin JWT |
| POST | `/api/auth/login` | — | Returns JWT (2h expiry) |
| GET | `/api/productos` | JWT | Cursor pagination (`?cursor=X&limit=Y`) |
| GET | `/api/productos/:sku` | JWT | Redis-cached response |
| POST | `/api/productos` | JWT (admin) | Enqueues `CREAR_PRODUCTO` to SQS |
| PUT | `/api/productos/:sku` | JWT (admin) | Enqueues `ACTUALIZAR_PRODUCTO` to SQS |
| POST | `/api/inventario/movimiento` | JWT | `ENTRADA`/`SALIDA`; enqueues `MOVIMIENTO_INVENTARIO` with `usuario_id` from the JWT |

Write routes validate bodies in `inventario-api/middlewares/validaciones.js` (400 before enqueueing). Roles: `1 = admin`, `2 = cajero` (`ROLES` in `authMiddleware.js`, seeded by `db/schema.sql`).

### Worker message types
- `CREAR_PRODUCTO` — inserts new product, auto-generates SKU if omitted
- `ACTUALIZAR_PRODUCTO` — payload `{sku, ...fields}`; only `nombre`/`descripcion`/`precio` (column allow-list, stock excluded)
- `MOVIMIENTO_INVENTARIO` — `SELECT ... FOR UPDATE` → update stock → insert historial → COMMIT, ROLLBACK on failure

Logic lives in `inventario-worker/handlers.js` (`crearHandlers({pool, cache})`, dependency-injected for tests); `index.js` is only the poll loop. A handler that throws leaves the message in the queue; after 3 receives SQS routes it to `inventario-dlq-queue`. The validation rules exist in both apps — change them together, in the same PR.

### Database schema (`db/schema.sql`)
- `roles` → `usuarios` (rol_id FK)
- `productos` (sku unique index)
- `historial_inventario` (FK to productos + usuarios; append-only audit trail)

### Deployment
- One golden AMI (`inventario-app-*`, Packer) contains both apps; both launch templates use it and their user-data only writes `.env` from SSM and starts PM2.
- ASGs reference `latest_version` of their launch template (not `$Latest`) so a new AMI triggers a rolling `instance_refresh` (new instance first). `desired_capacity` is in `ignore_changes`.
- CI authenticates to AWS with GitHub OIDC: `inventario-gha-plan` (PRs, read-only) and `inventario-gha-deploy` (only jobs in the `production` environment).

## Environment Variables

Both apps load `.env` via dotenv. In AWS, the EC2 user-data in `infra-aws/compute_ASG.tf` reads secrets from **SSM Parameter Store** and writes `.env` at boot. See each project's `.env.example`.

Required for the API (it exits at startup if any is missing): `DB_WRITE_HOST`, `DB_READ_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `REDIS_URL`, `SQS_QUEUE_URL`, `JWT_SECRET`, `AWS_REGION`.

Required for the worker: `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `SQS_QUEUE_URL`, `AWS_REGION`. Optional: `REDIS_URL` (cache invalidation).

Both: `DB_SSL=false` disables SSL for local Docker Postgres (SSL is on by default for RDS).

Terraform inputs (all optional; CI passes them from GitHub repository variables): `environment`, `ssh_public_key`, `ssh_allowed_cidrs`, `safelist_ips`. Template: `infra-aws/terraform.tfvars.example`.

## Key Design Decisions

- **Read/write pool split**: `inventario-api/config/db.js` exports two pg pools — use the write pool for mutations and the read pool for queries.
- **Async writes via SQS**: Product creation/updates are never written directly from the API; they are enqueued and processed by the worker. Responses to clients are optimistic.
- **Cache-aside pattern**: Redis stores product-by-SKU responses. The **worker** deletes `producto:<sku>` after committing an update or movement; the 1-hour TTL is only a fallback.
- **Secrets are generated, never written**: `random_password` in `infra-aws/ssm.tf` → RDS + SSM. Never put a secret in a `.tf` file, `.env.example` or commit; Terraform state (which contains them) lives only in the S3 backend.
- **WAF rules** (`infra-aws/waf.tf`, attached to the ALB): IP safelist first; geoblocking restricts traffic to MX/US/CA/CO/AR/CL; auth endpoints always blocked above 100 req/5 min per IP; the general 500 req/5 min per-IP limit is `COUNT` in staging and `BLOCK` in production (`var.environment`).
- **Never commit**: `.env`, `*.tfstate*`, `*.tfvars`, database dumps (`backup*.sql`), `compute_staticEC2.tf` (deprecated, untracked). See `.gitignore`. Line endings are LF (`.gitattributes`).
