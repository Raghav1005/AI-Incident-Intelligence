# SignalOps — AI Incident Intelligence

A local-first incident detection and root-cause analysis MVP. It ingests structured or plain-text application logs, stores normalized events, correlates database degradation with downstream payment and HTTP failures, and creates incidents whose hypotheses link directly to the log evidence used.

## Run it

### Docker Compose

From the repository root:

```sh
docker compose up --build
```

Open the dashboard at [http://localhost:3000](http://localhost:3000) and the API docs at [http://localhost:8000/docs](http://localhost:8000/docs). Select **Load demo incident** to insert a short database-to-payment failure sequence and see the investigation. The demo is inserted once; repeated clicks do not duplicate it.

### Run services separately

Start PostgreSQL with `docker compose up postgres`, then in separate terminals:

```sh
cd backend
python -m pip install -r requirements.txt
uvicorn app.main:app --reload
```

```sh
cd frontend
python -m http.server 3000
```

To use SQLite instead of PostgreSQL, set `DATABASE_URL=sqlite:///./incident_intelligence.db` in the backend environment. The backend also runs without Docker when that setting is supplied.

## Pipeline

1. `POST /logs/` accepts normalized JSON; `POST /logs/ingest` parses a line like `2026-09-22 14:32:41 ERROR payment-service Connection timeout for database`.
2. Events are stored in PostgreSQL (or SQLite for local development). Severity, service, timestamp, and message remain queryable.
3. A transparent correlation pass checks the last 15 minutes for database latency/connection signals, payment failures, and HTTP 5xx events. It creates an incident when payment failures correlate with database signals or multiple 5xx events appear.
4. The incident includes the hypothesis, impact, confidence, recommended investigation steps, and timestamped evidence records containing source log IDs and messages. The analysis is deterministic; it does not claim an LLM inferred facts that are not in the evidence.

## API overview

| Route | Purpose |
| --- | --- |
| `POST /logs/` | Ingest a normalized log event |
| `POST /logs/ingest` | Parse and ingest a raw log line |
| `GET /logs/?service=payment-service&limit=100` | Search recent logs |
| `GET /incidents` | List incidents and their evidence |
| `GET /incidents/{id}` | Get one incident report |
| `POST /incidents/analyze` | Run correlation over recent logs |
| `GET /metrics/summary` | 15-minute error and event summary |
| `GET /services/graph` | Service dependency graph |
| `POST /demo/seed` | Load the sample incident once |

## Current scope

This is a working MVP scaffold, not a distributed production deployment. The service graph and metrics are demo-level summaries; ingestion is direct HTTP rather than Kafka; anomaly correlation uses explainable rules rather than a fitted Isolation Forest; Redis and an LLM tool-calling agent are not wired yet. These are explicit extension points for the next iteration. The existing Isolation Forest module remains available for future metric-window scoring.
