from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models.incident import Incident
from app.models.log_event import LogEvent
from app.schemas.incident import IncidentResponse
from app.services.investigator import investigate

router = APIRouter(tags=["Incidents"])


@router.get("/incidents", response_model=list[IncidentResponse])
def list_incidents(db: Session = Depends(get_db)):
    return db.query(Incident).order_by(Incident.detected_at.desc()).limit(100).all()


@router.get("/incidents/{incident_id}", response_model=IncidentResponse)
def get_incident(incident_id: int, db: Session = Depends(get_db)):
    incident = db.get(Incident, incident_id)
    if not incident:
        raise HTTPException(status_code=404, detail="Incident not found")
    return incident


@router.post("/incidents/analyze", response_model=IncidentResponse | None)
def analyze_logs(service: str = "payment-service", db: Session = Depends(get_db)):
    return investigate(db, service)


@router.get("/metrics/summary")
def metrics_summary(db: Session = Depends(get_db)):
    now = datetime.utcnow()
    recent = db.query(LogEvent).filter(LogEvent.timestamp >= now - timedelta(minutes=15)).all()
    errors = [row for row in recent if row.level.upper() in ("ERROR", "CRITICAL")]
    services = sorted({row.service for row in recent})
    return {"window_minutes": 15, "log_count": len(recent), "error_count": len(errors),
            "error_rate": round(len(errors) / max(len(recent), 1) * 100, 1), "services": services,
            "series": [{"time": (now - timedelta(minutes=14-i)).strftime("%H:%M"), "errors": sum(1 for row in errors if row.timestamp >= now - timedelta(minutes=14-i) and row.timestamp < now - timedelta(minutes=13-i))} for i in range(15)]}


@router.get("/services/graph")
def service_graph():
    return {"nodes": [{"id": "frontend", "label": "Frontend", "type": "app"}, {"id": "api", "label": "API", "type": "app"},
                       {"id": "payment-service", "label": "Payment", "type": "affected"}, {"id": "user-service", "label": "User", "type": "app"},
                       {"id": "database", "label": "Database", "type": "dependency"}],
            "edges": [{"from": "frontend", "to": "api"}, {"from": "api", "to": "payment-service"},
                      {"from": "api", "to": "user-service"}, {"from": "payment-service", "to": "database"}]}


@router.post("/demo/seed")
def seed_demo(db: Session = Depends(get_db)):
    now = datetime.utcnow()
    if db.query(LogEvent).filter(LogEvent.message.like("%DEMO:%")).first():
        return {"message": "Demo dataset already loaded", "log_count": db.query(LogEvent).count()}
    samples = [
        (-7, "INFO", "database", "DEMO: Database query latency normal at 42ms"),
        (-6, "WARNING", "database", "DEMO: Database query latency increased to 890ms"),
        (-5, "ERROR", "payment-service", "DEMO: Database connection pool exhausted; connection timeout"),
        (-4, "ERROR", "payment-service", "DEMO: Payment request timeout waiting for database"),
        (-3, "ERROR", "api", "DEMO: HTTP 500 internal server error on checkout"),
        (-2, "ERROR", "api", "DEMO: HTTP 500 internal server error on checkout"),
        (-1, "CRITICAL", "payment-service", "DEMO: Payment failures elevated; database timeout"),
        (0, "INFO", "frontend", "DEMO: Checkout requests are being retried"),
    ]
    db.add_all([LogEvent(timestamp=now + timedelta(minutes=offset), level=level, service=service, message=message)
                for offset, level, service, message in samples])
    db.commit()
    incident = investigate(db, "payment-service", now)
    return {"message": "Demo incident created", "log_count": len(samples), "incident_id": incident.id if incident else None}
