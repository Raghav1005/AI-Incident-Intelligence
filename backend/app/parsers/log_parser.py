import re
from datetime import datetime


LOG_PATTERN = re.compile(
    r"(?P<timestamp>\S+ \S+)"
    r"\s+(?P<level>INFO|WARNING|ERROR|CRITICAL)"
    r"\s+(?P<service>\S+)"
    r"\s+(?P<message>.*)"
)


def parse_log(log_line: str) -> dict:
    match = LOG_PATTERN.match(log_line)

    if not match:
        raise ValueError(f"Invalid log format: {log_line}")

    data = match.groupdict()

    return {
        "timestamp": datetime.strptime(
            data["timestamp"],
            "%Y-%m-%d %H:%M:%S",
        ),
        "level": data["level"],
        "service": data["service"],
        "message": data["message"],
    }