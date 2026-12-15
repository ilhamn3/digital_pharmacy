# Pharmacy AI Reporting Service (`apps/agent`)

Phase 3 Python FastAPI service for the Digital Pharmacy POS. It produces monthly business analysis reports by consuming pre-computed financial aggregates from the Phase 2 Node.js API, generating Gemini-written insights that are validated against the computed numbers, rendering Sinhala/Tamil-capable PDFs, and delivering monthly reports via email.

## Architecture

- **Framework**: FastAPI + Uvicorn (Python 3.12, as in the Dockerfile)
- **LLM**: Google Gemini via the official `google-genai` SDK (`gemini-3.5-flash-lite` by default). The model is pinned in config (`GEMINI_MODEL`) and logged per report. Gemini only writes the explanation; every number comes from the Phase 2 services.
- **Data boundary**: Node.js Express (`apps/api`) is the source of truth for all financial calculations. This service reads report numbers from the API's internal endpoint (`GET /api/internal/reports/monthly`, authenticated with `AGENT_SERVICE_TOKEN`) and must never mutate sales, purchases, stock, customer, or supplier records. Its own database role (`AGENT_DATABASE_URL`) can only read `settings` and read/write `report_logs`.
- **Privacy**: Customer personal data (`customers.name`, `customers.phone`, `doctor_name`, `patient_name`, `notes`) is never sent to Gemini, PDFs, or emails. Note: Google AI Studio's unpaid tier allows Google to use/review inputs and should only be used with synthetic/seeded test data; for a real pharmacy in production (which sends shop name and financial totals), use a **paid Gemini API key** or set `LLM_ENABLED=false`.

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
│   ├── agent/                   # Gemini client and prompt-injection-safe prompt builder
│   ├── schemas/                 # Strict Pydantic report, health, and insight schemas
│   ├── tools/                   # 8 read-only report tools with Pydantic arg validation
│   ├── services/                # Report data client, builder, validator, insights, PDF, email
│   └── scheduler/               # (Upcoming) APScheduler monthly job
├── tests/
├── requirements.txt
├── requirements-dev.txt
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

3. Install dependencies (including pytest for local development):
   ```powershell
   python -m pip install --upgrade pip
   pip install -r requirements-dev.txt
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
| `LLM_ENABLED` | Set `false` to send numbers-only reports without calling Gemini | `true` |
| `GEMINI_API_KEY` | Google Gemini API key from Google AI Studio (secret) | *(empty)* |
| `GEMINI_MODEL` | Pinned Gemini model ID, logged per report | `gemini-3.5-flash-lite` |
| `LLM_TIMEOUT_S` | Gemini request timeout in seconds | `60` |
| `LLM_MAX_TOKENS` | Output token cap per insights request | `4096` |
| `NODE_API_INTERNAL_URL` | Internal URL for the Node.js API (e.g. `http://api:4000` in Docker) | *(empty)* |
| `AGENT_SERVICE_TOKEN` | Shared secret for the API's internal report endpoints (min 32 chars, secret) | *(empty)* |
| `AGENT_DATABASE_URL` | Connection string for the restricted `pharmacy_agent` role (secret) | *(empty)* |
| `EMAIL_PROVIDER_KEY` | Resend API key (secret) | *(empty)* |
| `EMAIL_FROM` | Sender address on the SPF/DKIM-verified domain | *(empty)* |

Get a free-tier Gemini API key at [Google AI Studio](https://aistudio.google.com/apikey) and set `GEMINI_API_KEY` in `.env` (never commit `.env`).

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
