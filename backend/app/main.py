from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.database import Base, engine
from app.models.log_event import LogEvent
from app.models.incident import Incident
from app.api.routes.logs import router as logs_router
from app.api.routes.incidents import router as incidents_router
from app.core.config import settings


Base.metadata.create_all(bind=engine)


app = FastAPI(
    title="AI Incident Intelligence Platform",
    description="AI-powered incident detection and root-cause analysis platform",
    version="0.1.0",
)
app.add_middleware(CORSMiddleware, allow_origins=[origin.strip() for origin in settings.api_cors_origins.split(",")],
                   allow_credentials=True, allow_methods=["*"], allow_headers=["*"])


app.include_router(logs_router)
app.include_router(incidents_router)


@app.get("/")
def root():
    return {
        "service": "AI Incident Intelligence Platform",
        "status": "running",
        "version": "0.1.0",
    }


@app.get("/health")
def health():
    return {
        "status": "healthy",
    }
