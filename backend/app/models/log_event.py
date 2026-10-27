from datetime import datetime

from sqlalchemy import DateTime, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class LogEvent(Base):
    __tablename__ = "log_events"

    id: Mapped[int] = mapped_column(
        Integer,
        primary_key=True,
        index=True,
    )

    timestamp: Mapped[datetime] = mapped_column(
        DateTime,
        index=True,
    )

    level: Mapped[str] = mapped_column(
        String(20),
        index=True,
    )

    service: Mapped[str] = mapped_column(
        String(100),
        index=True,
    )

    message: Mapped[str] = mapped_column(
        Text,
    )