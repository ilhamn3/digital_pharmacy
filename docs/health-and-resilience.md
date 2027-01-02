# Health endpoints and database outages

## Health endpoints

Both are on the API itself, outside `/api`. They need no login and never return details: no error text, version, host name or database time.

| Endpoint | Question it answers | Answers |
| --- | --- | --- |
| `GET /health` | Is the process alive? Never touches the database. | `200 {"status":"ok"}` |
| `GET /health/ready` | Can it serve requests, meaning does the database answer? | `200 {"status":"ready"}`, or `503 {"status":"unavailable"}` with `Retry-After` |

`/health/ready` answers within about 2 seconds, even when the database hangs. Simultaneous calls share one database check, so calling it often cannot use up the connection pool. It also turns 503 while every connection is busy.

### Docker

`docker-compose.yml` uses **`/health`** for the API's `healthcheck`. Do not change it to `/health/ready`. If the database is down, the API is still healthy and recovers by itself when the database returns. Marking it unhealthy would get it restarted for nothing by any supervisor that acts on health, such as Swarm or autoheal. It would also stop `web` and `agent` from starting.

Plain Docker restarts a container when its process **exits** (`restart: unless-stopped`), not when it becomes unhealthy.

### Reverse proxy

Use **`/health/ready`** to decide whether to send traffic, and `/health` for an uptime monitor of the process.

- With several API instances, a health check on `/health/ready` takes an instance that has lost the database out of rotation.
- With one instance, do not take it out of rotation. Let the API's own 503 JSON through, so that the POS can show its message. Replacing it with the proxy's HTML error page hides it.
- Pass the `Retry-After` header on unchanged, and do not cache `/health*` (the API sends `Cache-Control: no-store`).
- Set the proxy's read timeout above `DB_CONNECTION_TIMEOUT_MS` + `DB_STATEMENT_TIMEOUT_MS`, for example 60 s. Otherwise it gives up before the API answers.
- Do not let the proxy retry `POST`, `PUT`, `PATCH` or `DELETE` by itself.

Example for Caddy with more than one API instance:

```
reverse_proxy api1:4000 api2:4000 {
    health_uri /health/ready
    health_interval 10s
    health_timeout 3s
}
```

## When the database is unavailable

Every route answers:

```
HTTP/1.1 503 Service Unavailable
Retry-After: 5

{ "error": "DATABASE_UNAVAILABLE", "message": "The system is temporarily unavailable. Please try again in a few seconds." }
```

This covers: no connection within `DB_CONNECTION_TIMEOUT_MS`, a full pool, connection refused or reset, too many connections (`53300`), and the database shutting down or ending the connection (`57P01` and similar). Business errors (400, 401, 403, 404, 409, 422) are unchanged. Any other failure is still a 500. That includes a statement cancelled by `DB_STATEMENT_TIMEOUT_MS`.

**Was it saved?** A transaction that did not commit leaves nothing behind. There is one unclear case: the connection is lost while `COMMIT` is running, so the API cannot know the result. Retrying with the **same idempotency key** is safe, because a saved request is replayed and not repeated. For a request without a key, check the list before entering it again.

## Settings

All optional; an empty value means the default.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DB_POOL_MAX` | 20 | Connections per API process. Keep the total well below PostgreSQL's `max_connections` (100). |
| `DB_CONNECTION_TIMEOUT_MS` | 5000 | How long a request waits for a connection before its 503 |
| `DB_IDLE_TIMEOUT_MS` | 30000 | An unused connection is closed after this |
| `DB_STATEMENT_TIMEOUT_MS` | 30000 | PostgreSQL cancels a longer statement (0 = never) |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 60000 | PostgreSQL closes a connection that leaves a transaction open and idle (0 = never) |

## For developers

- Get a connection only through `withTransaction` or `withClient` (`apps/api/src/db/transaction.ts`), never `pool.connect()`. Inside the block, use `client`, not `pool`: a request that holds one connection and waits for a second can block the whole pool.
- Create routers with `createRouter()` (`apps/api/src/utils/async-router.ts`), not `Router()`. It passes an async handler's errors to the central error handler.
- End a route's `catch` with `sendServerError(res, err, message)`.
- In the log, `🚨 [unhandledRejection]` is a bug to fix, and the server keeps running. After `🚨 [uncaughtException]` the process exits and Docker starts a new one.
