"""
app/main.py
───────────
Application entry-point.

- Creates the FastAPI instance with metadata (title, version, docs URL).
- Registers all routers.
- Exposes a /health endpoint that verifies both the app and the DB are alive.
- On startup, ensures the PostGIS extension exists in the database.
- Logs a loud warning when ALLOW_DEV_LOGIN=true so it can never be enabled
  by accident in production.
"""

import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Depends
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db import get_db, engine

logger = logging.getLogger(__name__)


# ── Lifespan (replaces deprecated @app.on_event) ────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Runs once on startup; teardown code goes after `yield`."""
    # Enable PostGIS extension if it exists on the system
    try:
        with engine.begin() as conn:
            conn.execute(text("CREATE EXTENSION IF NOT EXISTS postgis;"))
            conn.execute(text("SELECT setval('users_id_seq', (SELECT COALESCE(MAX(id), 1) FROM users));"))
        print("[OK] PostGIS extension and users sequence ensured.")
    except Exception as exc:
        print(f"[WARNING] Startup DB setup note: {exc}")

    # ── Dev-login safety warning ──────────────────────────────────────────────
    if settings.ALLOW_DEV_LOGIN:
        logger.warning(
            "\n"
            "╔══════════════════════════════════════════════════════════════╗\n"
            "║  ⚠️  WARNING: ALLOW_DEV_LOGIN=true                           ║\n"
            "║  POST /auth/dev-login is ENABLED — anyone can authenticate  ║\n"
            "║  as any email without a real Google token.                  ║\n"
            "║  This MUST be disabled (false) in production.               ║\n"
            "╚══════════════════════════════════════════════════════════════╝"
        )

    yield
    # Shutdown logic (e.g. close connection pools) would go here


# ── App factory ──────────────────────────────────────────────────────────────

app = FastAPI(
    title="Ambulance & Hospital Allocation API",
    description="MVP backend for geo-aware ambulance dispatch and hospital bed allocation.",
    version="0.1.0",
    docs_url="/docs",
    redoc_url="/redoc",
    lifespan=lifespan,
)

# All origins in development; elsewhere only those listed in CORS_ORIGINS.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if settings.APP_ENV == "development" else settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ── Routers ──────────────────────────────────────────────────────────────────
from app.routers import hospitals, ambulances, incidents, users
from app.routers import test_transcribe  # validation-only; not mounted in production
from app.routers import auth, drivers, tracking, control_room

app.include_router(hospitals.router,     prefix="/hospitals",  tags=["Hospitals"])
app.include_router(ambulances.router,    prefix="/ambulances", tags=["Ambulances"])
app.include_router(incidents.router,     prefix="/incidents",  tags=["Incidents"])
app.include_router(tracking.router,      prefix="/incidents",  tags=["Incidents"])
app.include_router(users.router,         prefix="/users",      tags=["Users"])
if settings.APP_ENV != "production":
    # Unauthenticated and spends Gemini quota, so never expose it in production.
    app.include_router(test_transcribe.router, prefix="/test", tags=["Test / Validation"])
app.include_router(auth.router,          prefix="/auth",       tags=["Auth"])
app.include_router(drivers.router,       prefix="/drivers",    tags=["Drivers"])
app.include_router(control_room.router,  prefix="/control-room", tags=["Control Room"])


# ── Health-check ─────────────────────────────────────────────────────────────

@app.get("/health", tags=["Meta"])
def health_check(db: Session = Depends(get_db)):
    """
    Returns HTTP 200 when both the application and the PostgreSQL/PostGIS
    database are reachable. Useful for Docker health-checks and load-balancer
    probes.
    """
    start = time.perf_counter()
    db.execute(text("SELECT 1"))
    db_latency_ms = round((time.perf_counter() - start) * 1000, 2)

    return {
        "status": "ok",
        "environment": settings.APP_ENV,
        "database": "reachable",
        "db_latency_ms": db_latency_ms,
    }
