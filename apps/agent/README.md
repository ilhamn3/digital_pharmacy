# Pharmacy AI Reporting Service (`apps/agent`)

Phase 3 Python FastAPI service for the Digital Pharmacy POS. It produces monthly business analysis reports by consuming pre-computed financial aggregates from the Phase 2 Node.js API, generating validated OpenAI insights, rendering Sinhala/Tamil-capable PDFs, and delivering monthly reports via email.

## Architecture

- **Framework**: FastAPI + Uvicorn (Python 3.11+)
- **Data boundary**: Node.js Express (`apps/api`) is the source of truth for all financial calculations. This service communicates with `apps/api` over an internal HTTP API (`NODE_API_INTERNAL_URL`) and must never mutate sales, purchases, stock, customer, or supplier records.
- **Privacy**: Customer personal data (`customers.name`, `customers.phone`, `doctor_name`, `patient_name`, `notes`) is never sent to OpenAI, PDFs, or emails.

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
│   ├── agent/                   # (Upcoming) OpenAI client, prompts, and agent orchestration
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
| `OPENAI_API_KEY` | OpenAI API secret key | *(empty)* |
| `OPENAI_MODEL` | OpenAI model identifier (explicitly configured, not assumed) | *(empty)* |
| `NODE_API_INTERNAL_URL` | Internal URL for Node.js Express API (e.g. `http://api:4000` in Docker) | *(empty)* |
| `LOG_LEVEL` | Logging level (`DEBUG`, `INFO`, `WARNING`, `ERROR`) | `INFO` |
| `TIMEZONE` | Business timezone | `Asia/Colombo` |
| `EMAIL_API_KEY` | Resend API key | *(empty)* |
| `EMAIL_FROM` | Sender email address | *(empty)* |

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
