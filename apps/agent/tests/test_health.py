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
    assert data["checks"]["openai"] in ("configured", "not_configured")
    assert data["checks"]["email"] in ("configured", "not_configured")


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
