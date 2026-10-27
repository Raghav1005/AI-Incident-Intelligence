from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models.log_event import LogEvent
from app.schemas.log import LogCreate, LogResponse
from app.services.investigator import investigate
from app.parsers.log_parser import parse_log


router = APIRouter(
    prefix="/logs",
    tags=["Logs"],
)


@router.post("/ingest", response_model=LogResponse)
def ingest_raw_log(log_line: str = Body(embed=True), db: Session = Depends(get_db)):
    """Parse and store a conventional `timestamp LEVEL service message` line."""
    try:
        normalized = parse_log(log_line)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    db_log = LogEvent(**normalized)
    db.add(db_log)
    db.commit()
    db.refresh(db_log)
    investigate(db, db_log.service)
    return db_log


@router.post(
    "/",
    response_model=LogResponse,
)
def create_log(
    log: LogCreate,
    db: Session = Depends(get_db),
):
    db_log = LogEvent(
        timestamp=log.timestamp,
        level=log.level,
        service=log.service,
        message=log.message,
    )

    db.add(db_log)
    db.commit()
    db.refresh(db_log)

    investigate(db, log.service)

    return db_log


@router.get(
    "/",
    response_model=list[LogResponse],
)
def get_logs(
    service: str | None = None,
    level: str | None = None,
    limit: int = 100,
    db: Session = Depends(get_db),
):
    query = db.query(LogEvent)

    if service:
        query = query.filter(
            LogEvent.service == service
        )

    if level:
        query = query.filter(
            LogEvent.level == level
        )

    return (
        query
        .order_by(LogEvent.timestamp.desc())
        .limit(min(max(limit, 1), 500))
        .all()
    )
