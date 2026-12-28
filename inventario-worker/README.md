# inventario-worker

> Part of the **[inventario_cache_aws](../README.md)** monorepo, together with [`inventario-api/`](../inventario-api) and [`infra-aws/`](../infra-aws). This folder was imported with its full history from the old `inventario_worker_sqs_aws` repository.

The background half of the inventory system. **[inventario-api](../inventario-api)** accepts write requests and puts them on an Amazon SQS queue. This worker long-polls that queue, applies each write to the PostgreSQL **primary** (with full transactions for stock movements), and deletes the matching Redis cache key so the API never serves a stale product.

| Project | Role | Talks to |
|---|---|---|
| **inventario-api** | HTTP entry point: authentication, roles, validation, reads, enqueuing writes | RDS replica and primary, Redis, SQS (producer) |
| **inventario-worker** (this repo) | Consumer: runs the queued writes and invalidates the cache | SQS (consumer), RDS primary, Redis |

Because writes go through the queue, the API stays fast and keeps working when the database is slow. Writes are never lost while the worker is down: SQS keeps them for up to 1 day. The worker fleet also scales on queue depth, independently of the API.

---

## Table of contents

- [Visual demo](#visual-demo)
- [How it works](#how-it-works)
  - [The poll loop](#the-poll-loop)
  - [Message types](#message-types)
  - [Failure handling and the DLQ](#failure-handling-and-the-dlq)
  - [Cache invalidation](#cache-invalidation)
  - [Deployment and scaling](#deployment-and-scaling)
- [Tech stack](#tech-stack)
- [Prerequisites](#prerequisites)
- [Getting started](#getting-started)
- [Usage examples](#usage-examples)
- [Testing](#testing)
- [Project structure](#project-structure)
- [Roadmap](#roadmap)

---

## Visual demo

### Where the worker sits

```mermaid
flowchart LR
    API[inventario-api] -- "SendMessage<br/>{accion, payload}" --> Q[[SQS<br/>inventario-inserciones-queue]]
    Q -- "ReceiveMessage ×10<br/>long poll 5s" --> W

    subgraph ASG_W[Worker Auto Scaling Group · 1–5 EC2]
        W[inventario-worker<br/>PM2]
    end

    W -- "INSERT / UPDATE<br/>BEGIN…COMMIT" --> DB[(RDS primary)]
    W -- "DEL producto:&lt;sku&gt;" --> R[(ElastiCache Redis)]
    W -- "DeleteMessage<br/>(only on success)" --> Q
    Q -. "receive count > 3" .-> DLQ[[inventario-dlq-queue<br/>14-day retention]]
    Q -. "> 100 visible msgs: +1 worker<br/>< 5 for 2 min: −1 worker" .-> CW[CloudWatch alarms] -.-> ASG_W
```

### What happens to one message

```mermaid
flowchart TD
    A[Receive message] --> B{JSON.parse Body}
    B -- invalid --> F
    B --> C{accion}
    C -- CREAR_PRODUCTO --> P1[INSERT productos<br/>generate SKU if missing,<br/>retry on collision]
    C -- ACTUALIZAR_PRODUCTO --> P2[UPDATE allowed columns<br/>→ DEL cache]
    C -- MOVIMIENTO_INVENTARIO --> P3[BEGIN → SELECT FOR UPDATE →<br/>UPDATE stock → INSERT historial →<br/>COMMIT → DEL cache]
    C -- unknown --> X[log warning]
    P1 & P2 & P3 -- ok --> D[DeleteMessage]
    X --> D
    P1 & P2 & P3 -- throws --> F[Log error, keep message.<br/>SQS redelivers after visibility timeout;<br/>3rd failure → DLQ]
```

---

## How it works

### The poll loop

[`index.js`](index.js) runs a single loop:

1. `ReceiveMessage` with `MaxNumberOfMessages: 10` and `WaitTimeSeconds: 5` (long polling, so an idle worker costs almost nothing).
2. For each message, call `procesarMensaje(Body)` from [`handlers.js`](handlers.js), **one at a time and in order**.
3. If it succeeds, `DeleteMessage`. If it fails, log the error and **leave the message in the queue**.
4. If SQS itself fails (network or permissions), log it, wait 5 s, and try again. The process doesn't crash.

On `SIGTERM` or `SIGINT` (for example `pm2 stop` or a scale-in), the worker finishes the current batch, closes the Postgres pool and the Redis connection, and exits.

### Message types

Every message body is `{ "accion": "<ACTION>", "payload": { ... } }`. The API builds and validates these; the worker checks them again before it writes anything.

#### `CREAR_PRODUCTO`

```json
{ "accion": "CREAR_PRODUCTO",
  "payload": { "sku": "LAP-0001", "nombre": "Laptop", "precio": 24999, "stock": 10, "descripcion": "16GB" } }
```

- Runs `INSERT INTO productos (sku, nombre, precio, stock, descripcion)`. `stock` defaults to 0.
- If `sku` is missing, the worker generates `<first 3 letters of nombre, uppercased>-<0–9999>`. If that SKU already exists (Postgres error `23505`), it generates a new one, up to **5 tries**.
- If the client sent a `sku` that already exists, the message fails and goes to the DLQ. The worker doesn't retry with a different SKU.

#### `ACTUALIZAR_PRODUCTO`

```json
{ "accion": "ACTUALIZAR_PRODUCTO", "payload": { "sku": "LAP-0001", "precio": 22999 } }
```

- Builds `UPDATE productos SET precio = $1, actualizado_en = CURRENT_TIMESTAMP WHERE sku = $2 RETURNING *`. Values are always bound as parameters.
- Only `nombre`, `descripcion` and `precio` are allowed. The column names come from the client's JSON, so this allow-list is what prevents SQL injection. `stock` is excluded on purpose: it changes only through movements, so every change is recorded in the audit trail.
- If no row matches the SKU, the message fails. After the update, the worker deletes `producto:<sku>` from Redis.

#### `MOVIMIENTO_INVENTARIO`

```json
{ "accion": "MOVIMIENTO_INVENTARIO",
  "payload": { "sku": "LAP-0001", "cantidad": 3, "tipo_movimiento": "SALIDA", "motivo": "Venta", "usuario_id": 5 } }
```

- Validates first: `cantidad` must be a positive integer, `tipo_movimiento` must be `ENTRADA` (stock in) or `SALIDA` (stock out), and `usuario_id` must be present. The API sets `usuario_id` from the caller's JWT.
- Then runs one transaction on a dedicated pool client:

  ```sql
  BEGIN;
  SELECT id, stock FROM productos WHERE sku = $1 FOR UPDATE;   -- row lock until COMMIT
  UPDATE productos SET stock = $1, actualizado_en = CURRENT_TIMESTAMP WHERE id = $2;
  INSERT INTO historial_inventario (producto_id, usuario_id, tipo_movimiento, cantidad, stock_resultante, motivo) VALUES (...);
  COMMIT;
  ```

- If the new stock would be negative, or any step fails, the worker runs **`ROLLBACK`**. The pool client is always released in a `finally` block.
- `FOR UPDATE` means two workers handling the same SKU at the same time are serialized, so neither can overwrite the other's result.
- After `COMMIT`, the worker deletes `producto:<sku>` from Redis.

Unknown `accion` values are logged and deleted from the queue.

### Failure handling and the DLQ

| Situation | What happens |
|---|---|
| Handler throws (validation, product not found, insufficient stock, DB error, invalid JSON) | Message **not deleted**. It becomes visible again after the SQS visibility timeout. |
| Same message fails on its 3rd receive | SQS moves it to **`inventario-dlq-queue`** (`maxReceiveCount = 3`), where it is kept for 14 days for investigation |
| SQS unreachable | Logged, 5 s back-off, loop continues |
| Redis unreachable during invalidation | Logged only. The message still **counts as a success**, because the DB write is already committed and retrying would apply it twice. The API's 1-hour TTL eventually clears the stale entry. |
| `DeleteMessage` fails after a successful write | Logged. The message can be delivered again; see the idempotency item in the [Roadmap](#roadmap). |

### Cache invalidation

The API caches `GET /api/productos/:sku` in Redis under `producto:<sku>` for 1 hour. Because the worker is the only process that changes product rows, it is also the one that deletes those keys, right after an update or a stock movement commits.

`REDIS_URL` is **optional**. Without it the worker still works, but the API may serve stale products for up to an hour.

### Deployment and scaling

Defined in `infra-aws/compute_ASG.tf`. The full guide is in [`../infra-aws/README.md`](../infra-aws/README.md).

- **Golden AMI** ([`infra-aws/packer/app.pkr.hcl`](../infra-aws/packer/app.pkr.hcl)): the same AMI as the API. It already contains `/home/ubuntu/inventario-worker`, with dependencies installed by `npm ci --omit=dev`, plus Node 24, PM2 and the AWS CLI. Nothing is downloaded at boot.
- **Launch template `worker_template`**: the user-data only reads the DB password from **SSM Parameter Store** (`/inventario/api/db_password`), writes `.env` (DB, Redis, SQS; mode 600), and starts `pm2 start index.js --name worker-inventario`. It also registers PM2 with systemd, so the worker comes back after a reboot.
- **ASG `worker-asg`**: 1–5 instances. It isn't attached to the load balancer; nothing outside calls the worker. Each deploy builds a new AMI, and an **instance refresh** replaces the workers one by one, starting the new instance before stopping the old. When an old worker stops, PM2 sends `SIGINT`, and the worker finishes its current batch before exiting. PM2 is started with `--kill-timeout 30000` so it waits up to 30 s instead of its default 1.6 s.
- **Scaling**: the CloudWatch alarm `cola-sqs-saturada` adds one worker when there are more than 100 visible messages (1 min). The alarm `cola-sqs-vacia` removes one when there are fewer than 5 for 2 minutes. Both have a 120 s cooldown.
- **IAM**: the instance profile has SQS and SSM read access.

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 LTS (local, CI and AMI; 18+ works), CommonJS |
| Queue | Amazon SQS via `@aws-sdk/client-sqs` v3 (long polling, redrive to DLQ) |
| Database | PostgreSQL 15 on RDS via `pg` (`Pool`, transactions, `FOR UPDATE`) |
| Cache | Redis 7 on ElastiCache via `redis` v5 (invalidation only) |
| Config | `dotenv`, SSM Parameter Store in AWS |
| Tests | `node:test` (built in) |
| Process manager | PM2 |
| Infrastructure | Terraform (ASG, CloudWatch alarms, IAM) |

---

## Prerequisites

- **Node.js** 18 or later, and npm
- **PostgreSQL** with the `inventario_api` schema. Locally, the root `docker-compose.yml` loads [`db/schema.sql`](../db/schema.sql) automatically.
- **An SQS queue** and AWS credentials that can receive and delete messages on it. The API must send to the **same** queue.
- *(Optional)* **Redis**, the same instance the API uses, for cache invalidation

---

## Getting started

**1. Start Postgres and Redis** (from the monorepo root). You can skip this if you already did it for the API. On the first start, the schema in `db/schema.sql` is applied automatically.

```bash
docker-compose up -d
```

To test stock movements you need a user id for `usuario_id`. Create the admin with the API's `npm run crear-admin`, as shown in the [API README](../inventario-api/README.md#getting-started).

**2. Configure**

```bash
cd inventario-worker
cp .env.example .env       # then set SQS_QUEUE_URL
```

| Variable | Required | Description |
|---|---|---|
| `DB_HOST` | yes | RDS **primary** (locally `localhost`). The worker never uses the replica. |
| `DB_USER`, `DB_PASSWORD`, `DB_NAME` | yes | Postgres credentials |
| `DB_PORT` | no | Default `5432` |
| `DB_SSL` | no | Set to `false` for local Docker Postgres. SSL is on by default, which RDS needs. |
| `SQS_QUEUE_URL` | yes | Same queue as the API's `SQS_QUEUE_URL` |
| `AWS_REGION` | yes | e.g. `us-east-1` |
| `REDIS_URL` | no | Same Redis as the API. Turns on cache invalidation. |

AWS credentials are picked up by the SDK's default chain: environment variables, `~/.aws`, or the EC2 instance profile.

**3. Install and run**

```bash
npm install
npm start                  # node index.js
```

Expected output:

```
Conectado a Redis, se invalidara el cache tras cada escritura
Worker escuchando la cola https://sqs.us-east-1.amazonaws.com/<account>/inventario-inserciones-queue
```

The first line means Redis is connected and the cache will be cleared after each write. The second means the worker is listening on the queue.

---

## Usage examples

Normally the API sends the messages. To exercise the worker on its own, send messages to the queue with the AWS CLI:

```bash
Q=https://sqs.us-east-1.amazonaws.com/<account>/inventario-inserciones-queue

# create a product with an auto-generated SKU
aws sqs send-message --queue-url $Q --message-body \
  '{"accion":"CREAR_PRODUCTO","payload":{"nombre":"Mouse inalambrico","precio":349.5,"stock":40}}'
# worker log: *Producto creado: Mouse inalambrico (MOU-3172)

# change the price
aws sqs send-message --queue-url $Q --message-body \
  '{"accion":"ACTUALIZAR_PRODUCTO","payload":{"sku":"MOU-3172","precio":299}}'
# worker log: *Producto actualizado: MOU-3172

# sell 5 units as user 1
aws sqs send-message --queue-url $Q --message-body \
  '{"accion":"MOVIMIENTO_INVENTARIO","payload":{"sku":"MOU-3172","cantidad":5,"tipo_movimiento":"SALIDA","motivo":"Venta","usuario_id":1}}'
# worker log: *Inventario actualizado: MOU-3172 -> stock 35
```

Check the result in the database:

```sql
SELECT sku, precio, stock FROM productos WHERE sku = 'MOU-3172';
SELECT tipo_movimiento, cantidad, stock_resultante, motivo, fecha
  FROM historial_inventario h JOIN productos p ON p.id = h.producto_id
 WHERE p.sku = 'MOU-3172' ORDER BY fecha;
```

A message that fails shows up in the log like this:

```
(x) Fallo el mensaje 7f3c…, se reintentara: Stock insuficiente. Stock actual: 35
```

The message failed and will be retried. After the third failure, inspect it in the DLQ:

```bash
aws sqs receive-message --queue-url ${Q/inserciones/dlq} --max-number-of-messages 10
```

---

## Testing

```bash
npm test                   # node --test
```

[`test/handlers.test.js`](test/handlers.test.js) runs the handlers against fake `pool` and `cache` objects. No database, Redis or AWS is needed. It checks:

- The exact SQL and parameters for each action
- That `ACTUALIZAR_PRODUCTO` doesn't fall through into a movement
- The column allow-list, including SQL-injection attempts in column names
- `FOR UPDATE`, `COMMIT` and `ROLLBACK` ordering, and that the pool client is always released
- Rejection of invalid `cantidad`, `tipo_movimiento` and `usuario_id`
- Retry when a generated SKU collides
- Cache invalidation, and tolerance of Redis failures
- That invalid JSON causes a failure, so the message is retried

---

## Project structure

```
inventario-worker/
├── index.js              # SQS poll loop: receive → procesarMensaje → delete; back-off; graceful shutdown
├── handlers.js           # crearHandlers({pool, cache}): CREAR_PRODUCTO, ACTUALIZAR_PRODUCTO, MOVIMIENTO_INVENTARIO
├── config/
│   ├── db.js             # writePool → RDS primary (DB_HOST), DB_SSL switch
│   └── redis.js          # optional Redis client (null when REDIS_URL is unset)
├── test/
│   └── handlers.test.js  # unit tests with fake pool/cache
├── .env.example
└── package.json
```

---

## Roadmap

- [ ] **Idempotency.** A movement that commits but whose `DeleteMessage` fails, or whose process dies in between, is applied again on redelivery. Store the SQS `MessageId` in `historial_inventario` with a unique constraint and skip duplicates.
- [ ] Treat permanent errors (validation, product not found, insufficient stock) differently from transient ones: send permanent errors straight to the DLQ, or record them for the API to report, instead of retrying them 3 times.
- [ ] Process the messages in a batch in parallel, keeping the order per SKU, for example with an SQS FIFO queue using the SKU as `MessageGroupId`.
- [ ] Add a CloudWatch alarm and a replay script for the DLQ.
- [ ] Add a health or heartbeat signal so the ASG can replace a worker that is stuck.
- [ ] Share the message contract and validation with the API as a shared module in the monorepo.
- [ ] Give the worker its own, smaller instance type or AMI if its resource profile drifts from the API's. Today they share one AMI for simplicity.
- [ ] Add integration tests against real Postgres and LocalStack SQS, and switch to structured JSON logs.
