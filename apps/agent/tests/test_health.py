import pytest
import httpx

from app.main import app, lifespan


@pytest.mark.asyncio
async def test_health_endpoint() -> None:
    async with lifespan(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.get("/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "healthy",
        "service": "pharmacy-agent",
        "environment": "development",
    }


@pytest.mark.asyncio
async def test_ready_endpoint_when_app_initialized() -> None:
    async with lifespan(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.get("/ready")

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ready"
    assert data["service"] == "pharmacy-agent"
    assert data["environment"] == "development"
    assert data["checks"]["app"] == "ready"
    assert data["checks"]["node_api"] in ("configured", "not_configured")
    assert data["checks"]["llm"] in ("configured", "not_configured", "disabled")
    assert data["checks"]["database"] in ("configured", "not_configured")
    assert data["checks"]["email"] in ("configured", "not_configured")
    assert "openai" not in data["checks"]


@pytest.mark.asyncio
async def test_ready_reports_llm_disabled(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.config import get_settings

    monkeypatch.setenv("LLM_ENABLED", "false")
    get_settings.cache_clear()
    try:
        async with lifespan(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://test",
            ) as client:
                response = await client.get("/ready")
        assert response.json()["checks"]["llm"] == "disabled"
    finally:
        get_settings.cache_clear()


def test_settings_default_model_is_pinned() -> None:
    from app.config import Settings

    settings = Settings(_env_file=None)
    assert settings.GEMINI_MODEL == "gemini-3.5-flash-lite"
    assert settings.SHOP_TZ == "Asia/Colombo"
    assert settings.llm_configured is False  # no key -> not configured
    assert settings.node_api_configured is False


def test_settings_node_api_requires_32_char_token() -> None:
    from app.config import Settings

    short = Settings(_env_file=None, NODE_API_INTERNAL_URL="http://api:4000", AGENT_SERVICE_TOKEN="short-token")
    assert short.node_api_configured is False

    valid = Settings(_env_file=None, NODE_API_INTERNAL_URL="http://api:4000", AGENT_SERVICE_TOKEN="a" * 32)
    assert valid.node_api_configured is True


@pytest.mark.asyncio
async def test_ready_endpoint_before_lifespan_startup() -> None:
    app.state.is_ready = False
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
    ) as client:
        response = await client.get("/ready")

    assert response.status_code == 503
    data = response.json()
    assert data["status"] == "not_ready"
    assert data["checks"]["app"] == "not_ready"
