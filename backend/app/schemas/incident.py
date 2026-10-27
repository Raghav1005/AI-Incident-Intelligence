from datetime import datetime

from pydantic import BaseModel, ConfigDict


class IncidentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    detected_at: datetime
    service: str
    severity: str
    status: str
    title: str
    probable_root_cause: str
    impact: str
    confidence: float
    evidence: list[dict]
    recommended_actions: list[str]
