# Pharmacy AI Reporting Service (`apps/agent`)

Phase 3 Python FastAPI service for the Digital Pharmacy POS. It produces monthly business analysis reports by consuming pre-computed financial aggregates from the Phase 2 Node.js API, generating Claude-written insights that are validated against the computed numbers, rendering Sinhala/Tamil-capable PDFs, and delivering monthly reports via email.

## Architecture

- **Framework**: FastAPI + Uvicorn (Python 3.12, as in the Dockerfile)
- **LLM**: Claude via the official `anthropic` SDK. The model is pinned in config (`ANTHROPIC_MODEL`) and logged per report. Claude only writes the explanation; every number comes from the Phase 2 services.
- **Data boundary**: Node.js Express (`apps/api`) is the source of truth for all financial calculations. This service reads report numbers from the API's internal endpoints (`NODE_API_INTERNAL_URL`, authenticated with `AGENT_SERVICE_TOKEN`) and must never mutate sales, purchases, stock, customer, or supplier records. Its own database role (`AGENT_DATABASE_URL`) can only read `settings` and read/write `report_logs`.
- **Privacy**: Customer personal data (`customers.name`, `customers.phone`, `doctor_name`, `patient_name`, `notes`) is never sent to Claude, PDFs, or emails.

## Folder Structure

```text
apps/agent/
├── app/
│   ├── __init__.py
│   ├── main.py                  # FastAPI app, lifespan, structured logging, error handlers
│   ├── config.py                # Pydantic settings loaded from environment variables
│   ├── api/
│   │   ├── __init__.py
│   │   └── routes.py            # /health and /ready endpoints
│   ├── agent/                   # (Upcoming) Claude client, prompts, and agent orchestration
│   ├── schemas/
│   │   ├── __init__.py
│   │   └── health.py            # Health & readiness response schemas
│   ├── services/                # (Upcoming) Report data client, validator, PDF, email
│   └── scheduler/               # (Upcoming) APScheduler monthly job
├── tests/
│   └── test_health.py
├── requirements.txt
├── Dockerfile
├── .env.example
├── .gitignore
└── README.md
```

## Windows PowerShell Setup

1. Navigate to `apps/agent`:
   ```powershell
   cd apps/agent
   ```

2. Create and activate a virtual environment:
   ```powershell
   python -m venv .venv
   .\.venv\Scripts\Activate.ps1
   ```

3. Install dependencies:
   ```powershell
   python -m pip install --upgrade pip
   pip install -r requirements.txt
   ```

4. Create your local `.env` from `.env.example` (never commit `.env` or `.venv`):
   ```powershell
   Copy-Item .env.example .env
   ```

## Environment Configuration

| Variable | Description | Default |
|---|---|---|
| `APP_NAME` | FastAPI service title | `Pharmacy AI Reporting Service` |
| `APP_ENV` | Runtime environment (`development`, `test`, `production`) | `development` |
| `APP_HOST` | Bind host | `0.0.0.0` |
| `APP_PORT` | Bind port | `8000` |
| `LOG_LEVEL` | Logging level (`DEBUG`, `INFO`, `WARNING`, `ERROR`) | `INFO` |
| `SHOP_TZ` | Business timezone; report months are Colombo calendar months | `Asia/Colombo` |
| `LLM_ENABLED` | Set `false` to send numbers-only reports without calling Claude | `true` |
| `ANTHROPIC_API_KEY` | Claude API key (secret) | *(empty)* |
| `ANTHROPIC_MODEL` | Pinned Claude model ID, logged per report | `claude-opus-5-5` |
| `LLM_TIMEOUT_S` | Claude request timeout in seconds | `60` |
| `LLM_MAX_TOKENS` | Output token cap per insights request | `16000` |
| `NODE_API_INTERNAL_URL` | Internal URL for the Node.js API (e.g. `http://api:4000` in Docker) | *(empty)* |
| `AGENT_SERVICE_TOKEN` | Shared secret for the API's internal report endpoints (secret) | *(empty)* |
| `AGENT_DATABASE_URL` | Connection string for the restricted `pharmacy_agent` role (secret) | *(empty)* |
| `EMAIL_PROVIDER_KEY` | Resend API key (secret) | *(empty)* |
| `EMAIL_FROM` | Sender address on the SPF/DKIM-verified domain | *(empty)* |

For local development against Claude, you can run `ant auth login` instead of setting `ANTHROPIC_API_KEY`; the SDK picks up that sign-in automatically. In Docker and production, set `ANTHROPIC_API_KEY`.

## Running FastAPI Locally

From `apps/agent` with `.venv` activated:

```powershell
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

- Health check: `http://localhost:8000/health`
- Readiness check: `http://localhost:8000/ready`
- Swagger UI: `http://localhost:8000/docs`
- ReDoc: `http://localhost:8000/redoc`

## Running Tests

From `apps/agent`:

```powershell
pytest -v
```

## Docker

From the repository root:

```powershell
docker compose config
docker compose build agent
docker compose up -d agent
```

Inside Docker Compose, `NODE_API_INTERNAL_URL` uses the Docker service name `http://api:4000`.
