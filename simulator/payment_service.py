import random
import time
from datetime import datetime

import requests


API_URL = "http://127.0.0.1:8000/logs/"


SERVICE = "payment-service"


def generate_log():
    timestamp = datetime.now()

    normal_logs = [
        "Payment processed successfully",
        "Payment request received",
        "Payment validation successful",
        "Payment response sent",
    ]

    failure_logs = [
        "Connection timeout for database",
        "Database connection pool exhausted",
        "Payment request timeout",
        "Failed to process payment",
    ]

    if random.random() < 0.10:
        level = "ERROR"
        message = random.choice(failure_logs)
    else:
        level = "INFO"
        message = random.choice(normal_logs)

    return {
        "timestamp": timestamp.isoformat(),
        "level": level,
        "service": SERVICE,
        "message": message,
    }


def send_log(log):
    response = requests.post(
        API_URL,
        json=log,
        timeout=5,
    )

    response.raise_for_status()


if __name__ == "__main__":

    while True:
        log = generate_log()

        print(log)

        try:
            send_log(log)
        except requests.RequestException as error:
            print(f"Failed to send log: {error}")

        time.sleep(1)