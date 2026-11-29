# inventario-api

> Part of the **[inventario_cache_aws](../README.md)** monorepo, together with [`inventario-worker/`](../inventario-worker) and [`infra-aws/`](../infra-aws).

A REST API for inventory management, built with Express and designed for AWS. It serves reads from a PostgreSQL read replica with a Redis cache in front, and it sends every product and stock write to an Amazon SQS queue. A separate service, **[inventario-worker](../inventario-worker)**, reads that queue, applies the writes in database transactions, and clears the stale cache entries.

The two projects work as a pair:

| Project | Role | Talks to |
|---|---|---|
| **inventario-api** (this repo) | HTTP entry point: authentication, roles, validation, reads, enqueuing writes | RDS read replica, RDS primary (users only), ElastiCache Redis, SQS (producer) |
| **inventario-worker** | Background consumer: runs the queued writes and invalidates the cache | SQS (consumer), RDS primary, ElastiCache Redis |

The infrastructure for both is defined with Terraform in [`../infra-aws`](../infra-aws).

---

## Table of contents

- [Visual demo](#visual-demo)
- [How it works](#how-it-works)
  - [Read path (cache-aside)](#read-path-cache-aside)
  - [Write path (async via SQS)](#write-path-async-via-sqs)
  - [The message contract between API and worker](#the-message-contract-between-api-and-worker)
  - [Authentication and roles](#authentication-and-roles)
  - [Validation](#validation)
  - [Data model](#data-model)
  - [AWS deployment](#aws-deployment)
- [Tech stack](#tech-stack)
- [Prerequisites](#prerequisites)
- [Getting started](#getting-started)
- [Usage examples](#usage-examples)
- [Testing](#testing)
- [Project structure](#project-structure)
- [Roadmap](#roadmap)

---

## Visual demo

### System overview

```mermaid
flowchart LR
    C([Client]) -->|HTTP :80| WAF[AWS WAF]
    WAF --> ALB[Application Load Balancer]
    ALB -->|:3000| API

    subgraph ASG_API[API Auto Scaling Group · 1–3 EC2]
        API[inventario-api<br/>Express · PM2 cluster]
    end

    API -- "GET /productos/:sku" --> R[(ElastiCache<br/>Redis)]
    API -- "reads + login" --> RR[(RDS read replica)]
    API -- "user registration" --> RP[(RDS primary)]
    API -- "SendMessage" --> Q[[SQS<br/>inventario-inserciones-queue]]

    subgraph ASG_W[Worker Auto Scaling Group · 1–5 EC2]
        W[inventario-worker<br/>PM2]
    end

    Q -- "ReceiveMessage<br/>(long polling)" --> W
    W -- "INSERT / UPDATE<br/>transactions" --> RP
    W -- "DEL producto:&lt;sku&gt;" --> R
    RP -. "async replication" .-> RR
    Q -. "after 3 failed receives" .-> DLQ[[SQS DLQ<br/>inventario-dlq-queue]]
    CW[CloudWatch alarms<br/>queue depth] -. "scale out / in" .-> ASG_W
```

### Lifecycle of a stock movement

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as inventario-api
    participant Q as SQS
    participant W as inventario-worker
    participant DB as RDS primary
    participant R as Redis

    C->>A: POST /api/inventario/movimiento (Bearer JWT)
    A->>A: verificarToken + validarMovimiento
    alt invalid body
        A-->>C: 400 {"error": "..."}
    else valid
        A->>Q: SendMessage {accion: MOVIMIENTO_INVENTARIO, payload + usuario_id from JWT}
        A-->>C: 202 Accepted {"mensaje": "Inventario encolado"}
    end
    W->>Q: ReceiveMessage (up to 10, wait 5s)
    W->>DB: BEGIN
    W->>DB: SELECT id, stock ... FOR UPDATE
    W->>DB: UPDATE productos SET stock = ...
    W->>DB: INSERT INTO historial_inventario ...
    W->>DB: COMMIT (ROLLBACK on error → message stays, retried, then DLQ)
    W->>R: DEL producto:<sku>
    W->>Q: DeleteMessage
```

---

## How it works

### Read path (cache-aside)

`GET /api/productos/:sku` uses the **cache-aside** pattern:

1. Look up the key `producto:<sku>` in Redis.
2. **Hit**: return the cached JSON right away.
3. **Miss**: query the **read replica** (`readPool`), store the row in Redis with `SETEX` and a **3600 s (1 h) TTL**, then return it.

The cache is kept fresh by the **worker**. After it commits an `ACTUALIZAR_PRODUCTO` or a `MOVIMIENTO_INVENTARIO`, it deletes `producto:<sku>`. The next `GET` then reads the new row. The 1-hour TTL is only a safety net, for example if the worker can't reach Redis.

`GET /api/productos` lists products with **cursor-based pagination** against the read replica. It orders by `id DESC`:

```json
{ "datos": [ ... ], "meta": { "hay_mas": true, "siguiente_cursor": 42 } }
```

To get the next page, send `?cursor=42`. `limit` defaults to 20 and must be between 1 and 100. `cursor` must be a positive integer. Any other value returns `400`.

> **Replica lag:** the replica is updated asynchronously, so a product created or changed a moment ago can take a short time to appear in reads.

### Write path (async via SQS)

The API never writes product or stock data itself. Each write request goes through these steps:

1. The JWT is verified, and the user's **role** is checked where the route requires one.
2. The **body is validated**. If it's invalid, the API returns `400` and nothing is queued.
3. The payload is wrapped in an envelope and sent to SQS through [`services/sqsService.js`](services/sqsService.js).
4. The API replies right away with **`202 Accepted`**.

The worker then processes the message. It deletes the message from the queue **only after it succeeds**. If processing fails, the message stays in the queue and SQS delivers it again. After **3 receives** it moves to `inventario-dlq-queue`, which keeps messages for 14 days.

So a `202` means *enqueued*, not *applied*. The API validates everything it can check without the database. Some failures only the database can detect, such as an unknown SKU, insufficient stock, or a duplicate SKU sent by the client. Those still reach only the DLQ; see the [Roadmap](#roadmap).

### The message contract between API and worker

Every message body has this shape:

```json
{ "accion": "<ACTION>", "payload": { ... } }
```

| `accion` | Sent by | Payload | What the worker does |
|---|---|---|---|
| `CREAR_PRODUCTO` | `POST /api/productos` | `{ sku?, nombre, precio, stock?, descripcion? }` | `INSERT INTO productos`. `stock` defaults to 0. If `sku` is missing, the worker generates `<first 3 letters of nombre>-<0–9999>` (e.g. `LAP-4821`), and generates a new one (up to 5 tries) if it collides with an existing SKU. |
| `ACTUALIZAR_PRODUCTO` | `PUT /api/productos/:sku` | `{ sku, nombre?, descripcion?, precio? }` | Parameterized `UPDATE productos SET ... WHERE sku = $n`, then invalidates the cache. It accepts only these columns. |
| `MOVIMIENTO_INVENTARIO` | `POST /api/inventario/movimiento` | `{ sku, cantidad, tipo_movimiento, motivo?, usuario_id }` | One transaction: `SELECT ... FOR UPDATE`, compute the new stock, reject if negative, `UPDATE productos`, `INSERT INTO historial_inventario`, `COMMIT`. Then invalidates the cache. |

`tipo_movimiento` is `ENTRADA` (stock in) or `SALIDA` (stock out). The API adds `usuario_id` from the JWT, never from the request body.

> **Change both repos together** if you change this contract. The rules are written twice: in [`middlewares/validaciones.js`](middlewares/validaciones.js) here and in [`handlers.js`](../inventario-worker/handlers.js) in the worker. Keep them in sync.

### Authentication and roles

| Role | `rol_id` | Can do |
|---|---|---|
| `admin` | 1 | Everything, including creating and updating products and registering users with any role |
| `cajero` (cashier) | 2 | Read products, record stock movements |

- `POST /api/auth/registro` (registration) hashes the password with **bcrypt** (10 salt rounds) and inserts the user through the **primary** pool.
  - Without a token, the user is always created as a **cajero**.
  - Registering any other `rol_id` requires an **admin** token. Otherwise it returns `403`.
  - A duplicate email returns `409`. An unknown `rol_id` returns `400`.
  - The first admin is created with [`scripts/crear-admin.js`](scripts/crear-admin.js) (`npm run crear-admin`). See [Getting started](#getting-started).
- `POST /api/auth/login` checks the credentials against the **read replica** and returns a **JWT** signed with `JWT_SECRET`. The token contains `{ id, rol_id }` and expires after **2 h**.
- Protected routes expect `Authorization: Bearer <token>`. If the header is missing, the API returns `403`. If the token is invalid or expired, it returns `401`. If the role is wrong, it returns `403`.
- The API **won't start** without `JWT_SECRET` or any other required variable. There is no default secret anymore.

### Validation

[`middlewares/validaciones.js`](middlewares/validaciones.js) checks bodies before they are queued:

| Endpoint | Rules |
|---|---|
| `POST /api/productos` | `nombre` must be non-empty text. `precio` must be a number ≥ 0. `stock` (optional) must be an integer ≥ 0. `sku` (optional) must be text. Any other fields are dropped. |
| `PUT /api/productos/:sku` | At least one field, and only `nombre`, `descripcion` or `precio`. `stock` is rejected because it changes only through movements, so every change ends up in `historial_inventario`. |
| `POST /api/inventario/movimiento` | `sku` is required. `cantidad` must be a positive integer. `tipo_movimiento` must be `ENTRADA` or `SALIDA`. |

### Data model

```mermaid
erDiagram
    roles ||--o{ usuarios : "rol_id"
    usuarios ||--o{ historial_inventario : "usuario_id"
    productos ||--o{ historial_inventario : "producto_id (ON DELETE CASCADE)"

    roles {
        int id PK
        varchar nombre UK
        text descripcion
    }
    usuarios {
        int id PK
        varchar email UK
        varchar password_hash
        int rol_id FK
        bool activo
        timestamp creado_en
    }
    productos {
        int id PK
        varchar sku UK
        varchar nombre
        text descripcion
        numeric precio
        int stock
        timestamp creadon_en
        timestamp actualizado_en
    }
    historial_inventario {
        int id PK
        int producto_id FK
        int usuario_id FK
        varchar tipo_movimiento
        int cantidad
        int stock_resultante
        text motivo
        timestamp fecha
    }
```

`historial_inventario` is an append-only audit trail. Every stock movement adds one row with the resulting stock. The schema, with the two roles as its only seed data, is versioned in [`../db/schema.sql`](../db/schema.sql).

### AWS deployment

The full infrastructure guide is in [`../infra-aws/README.md`](../infra-aws/README.md). This is the API's part of it:

| Piece | Where it's defined | Notes |
|---|---|---|
| Golden AMI | [`infra-aws/packer/app.pkr.hcl`](../infra-aws/packer/app.pkr.hcl) | Ubuntu 22.04 with Node 24, PM2 and the AWS CLI. Holds **both** apps, installed with `npm ci --omit=dev` from a `git archive` of the repo. |
| API instances | `infra-aws/compute_ASG.tf` | ASG of 1–3 `t3.micro` behind the ALB (ALB health check on `/ping`). Scales on `ALBRequestCountPerTarget` with a target of 1000. Runs `pm2 start index.js -i max` (cluster mode). Each new AMI is rolled out with an instance refresh: the new instance starts before the old one stops. |
| Secrets | `infra-aws/ssm.tf` | `db_password` and `jwt_secret` are **generated by Terraform** (`random_password`), stored in SSM Parameter Store, and read by the EC2 user-data, which writes them to `.env` (mode 600) |
| Database | `infra-aws/database.tf` | RDS PostgreSQL 15 primary plus a read replica, in private subnets |
| Cache | `infra-aws/database.tf` | ElastiCache Redis, single node, reachable from both the API and the worker (`ec2_sg`) |
| Queues | `infra-aws/messaging.tf` | Main queue with a 1-day retention and a redrive policy (`maxReceiveCount = 3`) to the DLQ |
| Edge protection | `infra-aws/waf.tf` | WAF attached to the ALB. Rules in priority order: safelisted IPs → block traffic from outside MX/US/CA/CO/AR/CL → 100 req / 5 min per IP on `/api/auth/(login\|registro)` → 500 req / 5 min per IP everywhere (`COUNT` in staging, `BLOCK` in prod) |
| CI/CD | [`../.github/workflows`](../.github/workflows) | `ci.yml` runs on every PR: tests, `terraform validate`, `terraform plan`. `deploy.yml` runs on `main`: tests → AMI → `terraform apply`, behind an approval. |

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 LTS (local, CI and AMI), CommonJS |
| Web framework | Express 5 |
| Database | PostgreSQL 15 (`pg` connection pools, split into read and write) |
| Cache | Redis 7 (`redis` v5 client) |
| Messaging | Amazon SQS (`@aws-sdk/client-sqs` v3) |
| Auth | `jsonwebtoken`, `bcrypt` |
| Tests | `node:test` (built in, no extra dependencies) |
| Config | `dotenv` locally, AWS SSM Parameter Store in the cloud |
| Process manager | PM2 |
| Infrastructure | Terraform, Packer, AWS (VPC, ALB, ASG, RDS, ElastiCache, SQS, WAF, CloudWatch, IAM) |
| Local dev | Docker Compose (Postgres and Redis), nodemon |

---

## Prerequisites

- **Node.js** 18 or later (24 LTS recommended, matching CI and the AMI), and npm
- **Docker** and **Docker Compose** (for local Postgres and Redis)
- **An AWS account and credentials** that can send to and receive from SQS. The write endpoints always call SQS, even locally. To stay offline, point the SDK at [LocalStack](https://github.com/localstack/localstack) instead.
- *For deployment only:* see the [infra-aws prerequisites](../infra-aws/README.md#prerequisites)

---

## Getting started

The commands below start from the monorepo root:

```
inventario_cache_aws/
├── docker-compose.yml
├── db/schema.sql
├── infra-aws/
├── inventario-api/      ← this project
└── inventario-worker/
```

**1. Start Postgres and Redis**

```bash
docker-compose up -d
```

On the first start (an empty `postgres_data` volume), Postgres runs [`db/schema.sql`](../db/schema.sql), which creates the tables and the two roles. To start over from scratch, run `docker-compose down -v`, which deletes the volume.

**2. Configure the API**

```bash
cd inventario-api
cp .env.example .env       # then set JWT_SECRET and SQS_QUEUE_URL
```

| Variable | Required | Description |
|---|---|---|
| `JWT_SECRET` | yes | Key used to sign JWTs. The API refuses to start without it. |
| `DB_WRITE_HOST` | yes | RDS primary (locally `localhost`) |
| `DB_READ_HOST` | yes | RDS read replica (locally the same `localhost`) |
| `DB_USER`, `DB_PASSWORD`, `DB_NAME` | yes | Postgres credentials |
| `DB_PORT` | no | Default `5432` |
| `DB_SSL` | no | Set to `false` for local Docker Postgres. SSL is on by default, which RDS needs. |
| `REDIS_URL` | yes | e.g. `redis://localhost:6379` |
| `SQS_QUEUE_URL`, `AWS_REGION` | yes | The queue the worker consumes |
| `PORT` | no | Default `3000` |

**3. Install and create the first admin**

Public registration only creates cashiers, so the first admin is created with a script:

```bash
npm install
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='a-long-password-here' npm run crear-admin
# Admin listo: { id: 1, email: 'admin@example.com', rol_id: 1 }
```

The password must be at least 12 characters. Running the script again with the same email resets the password and makes sure the account is an active admin.

In AWS, RDS isn't reachable from the internet. Open a shell on an API instance with `aws ssm start-session --target <instance-id>`, then run the same command in `/home/ubuntu/inventario-api`.

**4. Run the API**

```bash
npm run dev                # nodemon; use `npm start` for plain node
```

You should see `✅ Conectado a Redis Exitosamente` (connected to Redis) and `🚀 Servidor de la API corriendo en http://localhost:3000` (API server running).

**5. Run the worker** in a second terminal, so the queued writes actually get applied. See the [worker README](../inventario-worker/README.md#getting-started).

```bash
cd ../inventario-worker
cp .env.example .env
npm install
npm start
```

**6. Smoke test**

```bash
curl http://localhost:3000/ping
# {"mensaje":"¡Todo el stack está funcionando!","postgres_db":"...","redis_cache":"¡Redis está vivo!"}
```

---

## Usage examples

All examples use `http://localhost:3000`. In AWS, replace it with the ALB DNS name.

**Log in as the admin and save the token**

```bash
ADMIN=$(curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.com","password":"a-long-password-here"}' | jq -r .token)
```

**Register a cashier.** This works without a token; the user is always created as a cajero.

```bash
curl -X POST http://localhost:3000/api/auth/registro \
  -H "Content-Type: application/json" \
  -d '{"email":"caja1@example.com","password":"S3cret!"}'
# 201 {"mensaje":"Usuario creado","usuario":{"id":2,"email":"caja1@example.com","rol_id":2}}
```

**Register another admin** (requires an admin token)

```bash
curl -X POST http://localhost:3000/api/auth/registro \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"email":"jefe@example.com","password":"S3cret!","rol_id":1}'
```

**Create a product** (admin, asynchronous)

```bash
curl -X POST http://localhost:3000/api/productos \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"nombre":"Laptop Pro 14","precio":24999.00,"stock":10,"descripcion":"16GB RAM"}'
# 202 {"mensaje":"producto encolado"}   ← the worker logs the generated SKU, e.g. LAP-4821
```

**Get a product by SKU** (cached)

```bash
curl http://localhost:3000/api/productos/LAP-4821 -H "Authorization: Bearer $ADMIN"
# 1st call → "Miss en cache" in API logs, read from replica
# 2nd call → "Hit en cache", served from Redis until the next write or 1 hour
```

**List products with pagination**

```bash
curl "http://localhost:3000/api/productos?limit=5" -H "Authorization: Bearer $ADMIN"
curl "http://localhost:3000/api/productos?limit=5&cursor=42" -H "Authorization: Bearer $ADMIN"
```

**Update a product** (admin, asynchronous)

```bash
curl -X PUT http://localhost:3000/api/productos/LAP-4821 \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"precio":22999.00}'
# 202 {"mensaje":"Actualizacion encolada"}

curl -X PUT http://localhost:3000/api/productos/LAP-4821 \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"stock":500}'
# 400 {"error":"campos no actualizables: stock (...; el stock cambia con /api/inventario/movimiento)"}
```

**Record a stock movement** (any logged-in user, asynchronous, transactional in the worker)

```bash
curl -X POST http://localhost:3000/api/inventario/movimiento \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"sku":"LAP-4821","cantidad":3,"tipo_movimiento":"SALIDA","motivo":"Venta mostrador"}'
# 202 {"mensaje":"Inventario encolado"}   ← usuario_id is taken from the token
```

### Endpoint reference

| Method | Path | Auth | Responses | Handled by |
|---|---|---|---|---|
| GET | `/ping` | none | 200 / 500, health of Postgres and Redis (ALB health check) | `app.js` |
| POST | `/api/auth/registro` | optional (admin for `rol_id ≠ 2`) | 201 / 400 / 401 / 403 / 409 | `authController.registro` |
| POST | `/api/auth/login` | none | 200 `{ token }` / 400 / 401 | `authController.login` |
| GET | `/api/productos` | JWT | 200 `{ datos, meta }` / 400 | `productoController.listarProductos` |
| GET | `/api/productos/:sku` | JWT | 200 / 404 | `productoController.getProductoBySku` |
| POST | `/api/productos` | JWT, admin | 202 / 400 / 403 | `productoController.crearProducto` → SQS |
| PUT | `/api/productos/:sku` | JWT, admin | 202 / 400 / 403 | `productoController.actualizarProducto` → SQS |
| POST | `/api/inventario/movimiento` | JWT | 202 / 400 | `inventarioController.registrarMovimiento` → SQS |

---

## Testing

```bash
npm test                   # node --test
```

[`test/api.test.js`](test/api.test.js) starts the real Express app on a random port and replaces `config/db.js` and `services/sqsService.js` with in-memory fakes, so it needs no Postgres, Redis or AWS. It covers:

- Token and role checks
- Admin-only registration of roles other than cajero
- Body validation
- The exact payloads sent to the queue, including `usuario_id` from the token
- Pagination
- Cache hits and misses

---

## Project structure

```
inventario-api/
├── index.js                      # Startup: checks required env vars, connects Redis, listens
├── app.js                        # Express app: JSON parser, routers, /ping (exported for tests)
├── config/
│   ├── db.js                     # writePool (DB_WRITE_HOST), readPool (DB_READ_HOST), redisClient, DB_SSL switch
│   └── db_nube.js                # Legacy single-pool config from before the read/write split (unused)
├── routes/
│   ├── authRoutes.js             # /registro (tokenOpcional), /login
│   ├── productoRoutes.js         # GET / and /:sku (JWT); POST / and PUT /:sku (JWT + admin + validation)
│   └── inventarioRoutes.js       # POST /movimiento (JWT + validation)
├── controllers/
│   ├── authController.js         # bcrypt + JWT; role rules for registration
│   ├── productoController.js     # cursor pagination, cache-aside read, enqueue create/update
│   └── inventarioController.js   # enqueue stock movement with usuario_id from the token
├── middlewares/
│   ├── authMiddleware.js         # verificarToken, tokenOpcional, soloAdmin, ROLES
│   └── validaciones.js           # body validators (mirror of the worker's rules)
├── services/
│   └── sqsService.js             # enviarACola(accion, payload): wraps and sends to SQS
├── scripts/
│   └── crear-admin.js            # npm run crear-admin: creates or resets an admin user
├── test/
│   └── api.test.js               # HTTP tests with fake db / redis / SQS
├── .env.example                  # Template for local .env
├── urlEndpoints.txt              # Notes: last known ALB / RDS / Redis endpoints
└── package.json
```

---

## Roadmap

**Reliability**
- [ ] **Idempotent movements.** If the worker commits a movement but crashes before deleting the message, SQS delivers it again and the stock changes twice. Add an idempotency key (for example the SQS `MessageId`) with a unique constraint in `historial_inventario`.
- [ ] Report write results to clients: return a request id with the `202` and add `GET /api/operaciones/:id`, so errors that only the database can detect (unknown SKU, insufficient stock) reach the caller instead of only the DLQ.
- [ ] Fall back to the replica when Redis is down. Right now `GET /api/productos/:sku` returns `500` if Redis is unreachable.
- [ ] Add a CloudWatch alarm on DLQ depth.

**Security**
- [ ] Decide whether cashiers should be limited to `SALIDA` movements, as the seeded role description suggests.
- [ ] Add HTTPS: an ACM certificate and a 443 listener on the ALB, redirecting 80 to 443. Today the API, and its JWTs, travel over plain HTTP.
- [ ] Infrastructure security items are tracked in the [infra-aws roadmap](../infra-aws/README.md#roadmap).

**Ops & DX**
- [ ] Share the message contract with the worker as a shared module in the monorepo, instead of keeping two copies of the validation.
- [ ] Add a schema migration tool (`db/schema.sql` is only applied to empty databases), a `docker-compose` profile with LocalStack SQS, and integration tests against real Postgres and Redis.
- [ ] Add structured logging, and remove the unused `config/db_nube.js` and the stale `urlEndpoints.txt`.
