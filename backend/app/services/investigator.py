from datetime import datetime, timedelta

from sqlalchemy.orm import Session

from app.models.incident import Incident
from app.models.log_event import LogEvent


def classify(message: str) -> str:
    text = message.lower()
    if "500" in text or "internal server error" in text:
        return "http_5xx"
    if any(term in text for term in ("connection pool", "database latency", "slow query", "database timeout", "db timeout")):
        return "database"
    if any(term in text for term in ("payment", "gateway", "checkout")) and any(term in text for term in ("timeout", "fail", "error", "declin")):
        return "payment_failure"
    return "other"


def investigate(db: Session, service: str, now: datetime | None = None) -> Incident | None:
    now = now or datetime.utcnow()
    window_start = now - timedelta(minutes=15)
    recent = db.query(LogEvent).filter(LogEvent.timestamp >= window_start).order_by(LogEvent.timestamp.asc()).all()
    if not recent:
        return None

    counts = {kind: [] for kind in ("database", "payment_failure", "http_5xx")}
    for row in recent:
        kind = classify(row.message)
        if kind in counts:
            counts[kind].append(row)
    signals = sum(bool(rows) for rows in counts.values())
    if not (len(counts["http_5xx"]) >= 2 or (counts["payment_failure"] and counts["database"])):
        return None

    open_incident = db.query(Incident).filter(Incident.status == "open", Incident.detected_at >= now - timedelta(minutes=15)).first()

    db_rows = counts["database"]
    payment_rows = counts["payment_failure"]
    http_rows = counts["http_5xx"]
    evidence = []
    for label, rows in (("Database degradation", db_rows), ("Payment failures", payment_rows), ("HTTP 5xx responses", http_rows)):
        if rows:
            first = rows[0]
            evidence.append({"label": label, "timestamp": first.timestamp.isoformat(), "service": first.service,
                             "message": first.message, "log_id": first.id, "count": len(rows)})

    if db_rows:
        cause = "Database connection saturation or elevated query latency"
        actions = ["Inspect database connection pool usage and wait queues.", "Review slow queries and database latency around the first recorded degradation.", "Check payment-service timeout and retry settings before increasing retries."]
        affected = "payment-service" if payment_rows else service
        confidence = min(0.94, 0.64 + 0.1 * (signals - 1))
    else:
        cause = "Elevated application errors; the available logs do not yet identify an upstream cause"
        actions = ["Inspect the affected service's recent deployments and error traces.", "Compare request latency and dependency health for the incident window."]
        affected = service
        confidence = 0.48
    if open_incident:
        open_incident.evidence = evidence
        open_incident.probable_root_cause = cause
        open_incident.recommended_actions = actions
        open_incident.impact = "Requests handled by the affected service may be failing or timing out."
        open_incident.confidence = confidence
        open_incident.severity = "critical" if len(http_rows) >= 3 else "high"
        db.commit()
        db.refresh(open_incident)
        return open_incident

    incident = Incident(detected_at=now, service=affected, severity="critical" if len(http_rows) >= 3 else "high",
                        status="open", title=f"Elevated errors detected in {affected}", probable_root_cause=cause,
                        impact="Requests handled by the affected service may be failing or timing out.", confidence=confidence,
                        evidence=evidence, recommended_actions=actions)
    db.add(incident)
    db.commit()
    db.refresh(incident)
    return incident
