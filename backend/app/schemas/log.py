from datetime import datetime

from pydantic import BaseModel


class LogCreate(BaseModel):
    timestamp: datetime
    level: str
    service: str
    message: str


class LogResponse(LogCreate):
    id: int

    class Config:
        from_attributes = True