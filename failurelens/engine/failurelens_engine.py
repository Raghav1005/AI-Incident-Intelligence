"""Local, deterministic FailureLens analysis engine. Repository files are data, never instructions."""
from __future__ import annotations

import ast
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from collections import defaultdict, deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    import networkx as nx
except ImportError:
    nx = None

PROTOCOL_VERSION = 1
MAX_INPUT_BYTES = 4 * 1024 * 1024
MAX_SOURCE_BYTES = 1 * 1024 * 1024
MAX_FILES = 5000
MAX_DIRECTORIES = 20_000
MAX_TOTAL_SOURCE_BYTES = 50 * 1024 * 1024
MAX_SYMBOLS = 20_000
MAX_GRAPH_EDGES = 50_000
MAX_TEST_CASES = 5000
EXCLUDED_DIRS = {".git", ".venv", "venv", "env", "node_modules", "__pycache__", ".tox", ".mypy_cache", ".pytest_cache", "dist", "build"}


class EngineError(Exception):
    pass


def validated_store_path(value: Any) -> Path:
    if not isinstance(value, str) or not value:
        raise EngineError("Evidence storage path is missing")
    candidate = Path(value)
    if not candidate.is_absolute() or candidate.suffix.lower() not in {".sqlite3", ".db"}:
        raise EngineError("Evidence storage must be an absolute SQLite file path")
    if candidate.exists() and candidate.is_symlink():
        raise EngineError("Evidence database symlinks are not accepted")
    return candidate.resolve(strict=False)


def safe_relative_path(root: Path, value: str) -> Path:
    if not isinstance(value, str) or not value or any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise EngineError("Invalid repository-relative path")
    candidate = Path(value.replace("\\", "/"))
    if candidate.is_absolute() or re.match(r"^[A-Za-z]:", value) or any(part in {"..", ""} for part in value.replace("\\", "/").split("/")):
        raise EngineError("Rejected absolute or traversal path")
    resolved = (root / candidate).resolve(strict=False)
    if not resolved.is_relative_to(root):
        raise EngineError("Rejected path outside the workspace")
    return resolved


def iter_python_files(root: Path):
    count = 0
    directory_count = 0
    total_source_bytes = 0
    for current, dirs, files in os.walk(root, topdown=True, followlinks=False):
        directory_count += 1
        if directory_count > MAX_DIRECTORIES:
            return
        base = Path(current)
        dirs[:] = sorted(d for d in dirs if d.lower() not in EXCLUDED_DIRS and not (base / d).is_symlink())
        for filename in sorted(files):
            if not filename.endswith(".py"):
                continue
            count += 1
            if count > MAX_FILES:
                return
            path = base / filename
            if path.is_symlink():
                continue
            try:
                size = path.stat().st_size
                if path.resolve(strict=False).is_relative_to(root) and size <= MAX_SOURCE_BYTES:
                    total_source_bytes += size
                    if total_source_bytes > MAX_TOTAL_SOURCE_BYTES:
                        return
                    yield path
            except OSError:
                continue


def module_name(root: Path, path: Path) -> str:
    relative = path.relative_to(root).with_suffix("")
    parts = list(relative.parts)
    if parts and parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def read_source_bounded(path: Path) -> str:
    with path.open("rb") as source_file:
        content = source_file.read(MAX_SOURCE_BYTES + 1)
    if len(content) > MAX_SOURCE_BYTES:
        raise ValueError("source file exceeds size limit")
    return content.decode("utf-8")


class SymbolVisitor(ast.NodeVisitor):
    def __init__(self):
        self.functions: list[dict[str, Any]] = []
        self.calls: set[str] = set()
        self.function_calls: dict[str, set[str]] = defaultdict(set)
        self.imports: set[str] = set()
        self._owners: list[str] = []

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef):
        qualified = ".".join([*self._owners, node.name])
        self.functions.append({"name": node.name, "qualified": qualified, "lineno": node.lineno,
                               "end_lineno": getattr(node, "end_lineno", node.lineno), "async": isinstance(node, ast.AsyncFunctionDef)})
        self._owners.append(node.name)
        for child in node.body:
            self.visit(child)
        self._owners.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node: ast.ClassDef):
        self._owners.append(node.name)
        for child in node.body:
            self.visit(child)
        self._owners.pop()

    def visit_Call(self, node: ast.Call):
        cursor: ast.expr = node.func
        pieces: list[str] = []
        while isinstance(cursor, ast.Attribute):
            pieces.append(cursor.attr)
            cursor = cursor.value
        if isinstance(cursor, ast.Name):
            pieces.append(cursor.id)
        if pieces:
            name = ".".join(reversed(pieces))
            self.calls.add(name)
            self.calls.add(name.split(".")[-1])
            if self._owners:
                self.function_calls[".".join(self._owners)].add(name)
                self.function_calls[".".join(self._owners)].add(name.split(".")[-1])
        self.generic_visit(node)

    def visit_Import(self, node: ast.Import):
        self.imports.update(alias.name for alias in node.names)

    def visit_ImportFrom(self, node: ast.ImportFrom):
        if node.module:
            self.imports.add(node.module)


def analyze(request: dict[str, Any]) -> dict[str, Any]:
    if nx is None:
        raise EngineError("NetworkX is missing. Install the engine dependency with: python -m pip install -r engine/requirements.txt")
    if request.get("version") != PROTOCOL_VERSION:
        raise EngineError("Unsupported FailureLens engine protocol version")
    root_value = request.get("root")
    if not isinstance(root_value, str) or not Path(root_value).is_absolute():
        raise EngineError("Workspace root must be an absolute path")
    root = Path(root_value).resolve()
    if not root.is_dir():
        raise EngineError("Workspace directory does not exist")
    supplied = request.get("changes")
    if not isinstance(supplied, list) or len(supplied) > MAX_FILES:
        raise EngineError("Invalid changed-file list")

    changed: dict[str, dict[str, Any]] = {}
    for item in supplied:
        if not isinstance(item, dict):
            raise EngineError("Invalid changed-file entry")
        path = safe_relative_path(root, item.get("path"))
        relative = path.relative_to(root).as_posix()
        changed_lines = item.get("changedLines", [])
        if not isinstance(changed_lines, list) or len(changed_lines) > 100_000 or any(not isinstance(x, int) or x < 1 for x in changed_lines):
            raise EngineError("Invalid changed line list")
        if path.suffix.lower() == ".py":
            changed[relative] = {"path": path, "changedLines": set(changed_lines)}

    started = time.monotonic()
    files: dict[str, dict[str, Any]] = {}
    definitions: dict[str, list[tuple[str, str, dict[str, Any]]]] = defaultdict(list)
    module_to_path: dict[str, str] = {}
    parse_errors: list[dict[str, str]] = []
    symbol_count = 0
    symbol_limit_reached = False
    graph_limit_reached = False

    for path in iter_python_files(root):
        relative = path.relative_to(root).as_posix()
        try:
            source = read_source_bounded(path)
            tree = ast.parse(source, filename=relative)
        except (OSError, UnicodeError, SyntaxError, ValueError):
            parse_errors.append({"path": relative, "reason": "Python syntax could not be parsed"})
            continue
        visitor = SymbolVisitor()
        visitor.visit(tree)
        remaining = max(0, MAX_SYMBOLS - symbol_count)
        if len(visitor.functions) > remaining:
            visitor.functions = visitor.functions[:remaining]
            symbol_limit_reached = True
        symbol_count += len(visitor.functions)
        mod = module_name(root, path)
        module_to_path[mod] = relative
        files[relative] = {"path": path, "tree": tree, "source": source, "module": mod,
                           "functions": visitor.functions, "calls": visitor.calls, "functionCalls": visitor.function_calls, "imports": visitor.imports}
        for fn in visitor.functions:
            definitions[fn["name"]].append((relative, mod, fn))

    graph = nx.DiGraph()
    for relative, info in files.items():
        graph.add_node("module:" + info["module"], kind="module", path=relative)
        for imported in info["imports"]:
            imported_path = module_to_path.get(imported)
            if imported_path:
                if graph.number_of_edges() < MAX_GRAPH_EDGES:
                    graph.add_edge("module:" + info["module"], "module:" + imported, relation="imports", evidence="AST import statement", confidence=1.0, confirmed=True)
                else:
                    graph_limit_reached = True
        for fn in info["functions"]:
            fn_node = f"function:{relative}:{fn['qualified']}:{fn['lineno']}"
            graph.add_node(fn_node, kind="function", path=relative, name=fn["name"], lineno=fn["lineno"], end_lineno=fn["end_lineno"])
            if graph.number_of_edges() < MAX_GRAPH_EDGES:
                graph.add_edge("module:" + info["module"], fn_node, relation="defines", evidence="AST function definition", confidence=1.0, confirmed=True)
            else:
                graph_limit_reached = True
            for called_name in info["functionCalls"].get(fn["qualified"], set()):
                candidates = definitions.get(called_name.split(".")[-1], [])
                if len(candidates) == 1:
                    target_path, _target_module, target = candidates[0]
                    target_node = f"function:{target_path}:{target['qualified']}:{target['lineno']}"
                    if fn_node != target_node:
                        if graph.number_of_edges() < MAX_GRAPH_EDGES:
                            graph.add_edge(fn_node, target_node, relation="calls", evidence=f"AST call name '{called_name}' uniquely matches a local function", confidence=0.55, confirmed=False)
                        else:
                            graph_limit_reached = True

    changed_functions: list[dict[str, Any]] = []
    changed_modules: list[str] = []
    for relative, change in changed.items():
        info = files.get(relative)
        if not info:
            parse_errors.append({"path": relative, "reason": "Changed file is deleted, unreadable, or could not be parsed"})
            continue
        changed_modules.append(info["module"])
        lines = change["changedLines"]
        for fn in info["functions"]:
            intersects = not lines or any(fn["lineno"] <= line <= fn["end_lineno"] for line in lines)
            if intersects:
                changed_functions.append({"path": relative, "name": fn["qualified"], "lineno": fn["lineno"], "endLine": fn["end_lineno"],
                                          "symbol": f"function:{relative}:{fn['qualified']}:{fn['lineno']}"})

    affected: dict[str, dict[str, Any]] = {}
    for changed_fn in changed_functions:
        target = changed_fn["symbol"]
        if target not in graph:
            continue
        for source_node in nx.ancestors(graph, target):
            data = graph.nodes[source_node]
            if data.get("kind") != "function":
                continue
            try:
                distance = nx.shortest_path_length(graph, source_node, target)
            except nx.NetworkXNoPath:
                continue
            key = source_node
            affected[key] = {"path": data["path"], "symbol": data["name"], "lineno": data["lineno"], "distance": distance,
                             "relationship": "inferred AST call-name match", "confidence": 0.55}

    test_cases: list[dict[str, Any]] = []
    changed_names = {item["name"].split(".")[-1] for item in changed_functions}
    changed_mod_names = set(changed_modules)
    for relative, info in files.items():
        if not (Path(relative).name.startswith("test_") or Path(relative).name.endswith("_test.py")):
            continue
        visitor = SymbolVisitor()
        visitor.visit(info["tree"])
        class_names = {node.name for node in ast.walk(info["tree"]) if isinstance(node, ast.ClassDef)}
        for fn in visitor.functions:
            if not fn["name"].startswith("test_"):
                continue
            owner = fn["qualified"].rsplit(".", 1)[0] if "." in fn["qualified"] else ""
            if owner and owner not in class_names:
                continue
            test_calls = visitor.function_calls.get(fn["qualified"], set())
            relevant = bool(test_calls.intersection(changed_names) or any(
                imp == mod or imp.startswith(mod + ".") for imp in info["imports"] for mod in changed_mod_names))
            test_cases.append({"id": f"{relative}::{fn['qualified']}", "path": relative, "name": fn["qualified"],
                               "lineno": fn["lineno"], "relevance": "inferred" if relevant else "discovered",
                               "confidence": 0.6 if relevant else 0.25})
            if len(test_cases) >= MAX_TEST_CASES:
                break
        if len(test_cases) >= MAX_TEST_CASES:
            break

    hypotheses = make_hypotheses(changed, files, changed_functions, affected, test_cases)
    secret_findings = []
    secret_patterns = [
        ("private_key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
        ("aws_access_key", re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b")),
        ("github_token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b")),
    ]
    for relative, change in changed.items():
        info = files.get(relative)
        if not info:
            continue
        for kind, pattern in secret_patterns:
            for match in pattern.finditer(info["source"]):
                secret_findings.append({"path": relative, "line": info["source"].count("\n", 0, match.start()) + 1, "kind": kind})
                if len(secret_findings) >= 100:
                    break
            if len(secret_findings) >= 100:
                break
    changed_paths = set(changed)
    changed_parse_failures = [item for item in parse_errors if item["path"] in changed_paths and item["reason"] == "Python syntax could not be parsed"]
    changed_parse_unavailable = [item for item in parse_errors if item["path"] in changed_paths and item["reason"] != "Python syntax could not be parsed"]
    validation_checks = [
        {"name": "Python syntax", "status": "failed" if changed_parse_failures else "inconclusive" if changed_parse_unavailable else "passed", "detail": "Changed Python files were parsed with Python AST; this is a syntax check only."},
        {"name": "Secret pattern review", "status": "review_required" if secret_findings else "passed", "detail": f"{len(secret_findings)} key-like pattern(s) found; only type and source location are recorded."},
        {"name": "Ruff", "status": "not_run", "detail": "No linter was launched automatically."},
        {"name": "mypy", "status": "not_run", "detail": "No type checker was launched automatically."},
        {"name": "Bandit", "status": "not_run", "detail": "No security analyzer was launched automatically."},
        {"name": "Dependency audit", "status": "not_run", "detail": "No dependency scanner was launched automatically."},
    ]
    changed_payload = []
    for path, value in sorted(changed.items()):
        source_hash = "deleted"
        try:
            if value["path"].is_file() and not value["path"].is_symlink():
                with value["path"].open("rb") as source_file:
                    source_content = source_file.read(MAX_SOURCE_BYTES + 1)
                source_hash = hashlib.sha256(source_content).hexdigest() if len(source_content) <= MAX_SOURCE_BYTES else "oversize"
        except OSError:
            source_hash = "unavailable"
        changed_payload.append({"path": path, "changedLines": sorted(value["changedLines"]), "sourceHash": source_hash})
    diff_hash = request.get("diffHash", "")
    if not isinstance(diff_hash, str) or len(diff_hash) > 64 or (diff_hash and not re.fullmatch(r"[a-fA-F0-9]{64}", diff_hash)):
        raise EngineError("Invalid diff change identifier")
    change_id = hashlib.sha256((json.dumps(changed_payload, sort_keys=True) + diff_hash).encode()).hexdigest()[:16]
    relevant_node_ids = {item["symbol"] for item in changed_functions} | set(affected)
    for node_id in list(relevant_node_ids):
        data = graph.nodes.get(node_id, {})
        if data.get("kind") == "function":
            relevant_node_ids.add("module:" + module_name(root, root / data["path"]))
    relevant_node_ids = set(list(relevant_node_ids)[:2000])
    relevant_graph = {"nodes": [{"id": key, **{k: v for k, v in data.items()}} for key, data in graph.subgraph(relevant_node_ids).nodes(data=True)],
                      "edges": [{"source": source, "target": target, **data} for source, target, data in graph.subgraph(relevant_node_ids).edges(data=True)][:5000]}
    report = {"schemaVersion": 1, "reportId": hashlib.sha256((change_id + datetime.now(timezone.utc).isoformat()).encode()).hexdigest()[:20],
              "changeId": change_id, "createdAt": datetime.now(timezone.utc).isoformat(), "status": "potential_failure" if hypotheses else "not_tested",
              "summary": f"Inspected {len(changed)} changed Python file(s); found {len(changed_functions)} changed function(s), {len(affected)} inferred callers, and {len(test_cases)} test case(s).",
              "changedFiles": [{"path": path, "changedLines": sorted(value["changedLines"]), "symbolCount": len([fn for fn in files.get(path, {}).get("functions", []) if not value["changedLines"] or any(fn["lineno"] <= line <= fn["end_lineno"] for line in value["changedLines"])])} for path, value in sorted(changed.items())],
              "changedFunctions": [{key: value for key, value in item.items() if key != "symbol"} for item in changed_functions],
              "impact": sorted(affected.values(), key=lambda x: (x["distance"], x["path"], x["lineno"])),
              "tests": test_cases, "hypotheses": hypotheses, "validationChecks": validation_checks,
              "secretFindings": secret_findings,
              "graph": relevant_graph,
              "limitations": ["Call relationships are inferred from AST name matches; dynamic dispatch and runtime behavior are not resolved.",
                              "A test is only a candidate based on syntax and import names; relevance is not guaranteed.",
                              "No repository code was executed during analysis, and passing tests cannot rule out untested failures.",
                              f"Repository scanning is bounded to {MAX_FILES} Python files, {MAX_DIRECTORIES} directories, {MAX_TOTAL_SOURCE_BYTES} total source bytes, {MAX_SOURCE_BYTES} bytes per file, {MAX_SYMBOLS} function symbols, and {MAX_TEST_CASES} tests.",
                              *( ["The dependency graph edge limit was reached; some relationships are omitted."] if graph_limit_reached else [] ),
                              *( ["The function symbol limit was reached; some relationships are omitted."] if symbol_limit_reached else [] ),
                              "Ruff, mypy, Bandit, and dependency auditing remain not run unless a future approved validation integration is added.",
                              "The Docker runner does not install project dependencies; missing dependencies make an experiment inconclusive."],
              "parseIssues": parse_errors, "analysisDurationMs": round((time.monotonic() - started) * 1000, 2)}
    store_path = request.get("storePath")
    if store_path:
        save_report(validated_store_path(store_path), report)
    return report


def make_hypotheses(changed, files, changed_functions, affected, tests):
    all_text = "\n".join(files[path]["source"] for path in changed if path in files).lower()
    changed_calls: set[str] = set()
    imports: set[str] = set()
    for path in changed:
        if path in files:
            changed_calls.update(files[path]["calls"])
            imports.update(files[path]["imports"])
    relevant_tests = [case["id"] for case in tests if case["relevance"] == "inferred"]
    candidates = []

    def add(kind, title, when, experiment, expected, locations):
        candidates.append({"id": hashlib.sha256((kind + title + str(locations)).encode()).hexdigest()[:12], "kind": kind,
                          "title": title, "description": when, "supportingEvidence": locations,
                          "potentialImpact": "A dependent operation may fail or return an unexpected result if the condition is not handled.",
                          "proposedExperiment": experiment, "expectedOutcome": expected,
                          "confidence": 0.35 if locations else 0.2, "limitations": "Rule-based review prompt; this is not a confirmed defect.",
                          "validationStatus": "not_tested", "candidateTests": relevant_tests[:10]})

    locations = []
    if any(word in all_text for word in ("sql", "database", "cursor", "connection", "session")) or any("sqlalchemy" in x or "sqlite" in x or "psycopg" in x for x in imports):
        locations = [{"path": path, "line": fn["lineno"], "symbol": fn["qualified"]} for path in changed for fn in (files.get(path) or {}).get("functions", [])][:5]
        add("database_unavailable", "Database unavailable", "The change touches code that appears to use a database or connection.",
            "Use a test double that raises a connection error, then check that the caller returns a bounded, actionable failure and closes acquired resources.",
            "The test should verify the defined error behavior and cleanup; the test double must not connect to a real database.", locations)
        if any(token in all_text for token in ("timeout", "connect_timeout", "pool_timeout")):
            add("database_timeout", "Database connection timeout", "The changed database path contains timeout configuration or handling.",
                "Use a test double that times out while acquiring a database connection and observe the caller's bounded timeout behavior.",
                "The operation terminates within its configured bound and returns an actionable failure without leaking a connection.", locations)
        if any(token in all_text for token in (".first(", ".fetchone(", ".one(", ".fetchall(", ".all(")):
            add("empty_database_result", "Empty database result", "A changed database path appears to retrieve rows that may be absent.",
                "Return an empty result from the database test double and exercise the changed caller.",
                "The caller handles the empty result without an uncaught exception or incorrect success response.", locations)

    if any(name in imports for name in ("requests", "httpx", "urllib", "aiohttp")) or any(word in all_text for word in ("requests.get", "requests.post", "httpx.", "urlopen(")):
        add("http_dependency_failure", "HTTP dependency failure", "The change appears to make or handle an outbound HTTP call.",
            "Use a mocked transport that raises a connection error and separately returns a 5xx response.",
            "The caller follows its documented error path, applies any bounded retry policy, and does not report a false success.",
            [{"path": path, "line": fn["lineno"], "symbol": fn["qualified"]} for path in changed for fn in (files.get(path) or {}).get("functions", [])][:5])
    if any(word in all_text for word in ("timeout", "retry", "backoff", "sleep(")):
        add("retry_timeout", "Retry and timeout behavior", "The changed code contains timeout or retry handling that may affect failure duration.",
            "Stub repeated dependency timeouts and observe retry count, elapsed bound, and final error handling.",
            "Retries stop at a finite configured limit and timeout behavior is observable without contacting a live service.",
            [{"path": path, "line": fn["lineno"], "symbol": fn["qualified"]} for path in changed for fn in (files.get(path) or {}).get("functions", [])][:5])
    if any(word in all_text for word in ("request", "payload", "input", "json", "parse(")):
        add("malformed_input", "Missing or malformed input", "The change appears to parse or consume external input.",
            "Exercise the changed function with missing, empty, and malformed values using local test inputs.",
            "Invalid input is rejected or normalized through the documented error path without an uncaught failure.",
            [{"path": path, "line": fn["lineno"], "symbol": fn["qualified"]} for path in changed for fn in (files.get(path) or {}).get("functions", [])][:5])
    if any(word in all_text for word in (".close(", "open(", "lock(", "acquire(", "connect(")) and not any(word in all_text for word in ("with ", "finally:")):
        add("resource_cleanup", "Resource cleanup on failure", "The change appears to acquire or open a resource without an obvious nearby context manager or finally block.",
            "Make the dependency double fail after resource acquisition and assert the resource is released.",
            "The acquired resource is released on both success and failure paths.",
            [{"path": path, "line": fn["lineno"], "symbol": fn["qualified"]} for path in changed for fn in (files.get(path) or {}).get("functions", [])][:5])
    if affected:
        add("dependent_regression", "Potential dependent-component regression", "Static call-name matching found local functions that may call a changed function.",
            "Run the listed related tests after approving the isolated experiment; add a focused caller test if no candidate exists.",
            "Relevant callers retain their expected behavior for normal, empty, and dependency-failure cases.",
            [{"path": item["path"], "line": item["lineno"], "symbol": item["symbol"]} for item in list(affected.values())[:5]])
    return candidates[:8]


def save_report(db_path: Path, report: dict[str, Any]):
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(db_path) as db:
        db.execute("CREATE TABLE IF NOT EXISTS reports (report_id TEXT PRIMARY KEY, change_id TEXT NOT NULL, created_at TEXT NOT NULL, report_json TEXT NOT NULL)")
        db.execute("INSERT OR REPLACE INTO reports VALUES (?, ?, ?, ?)", (report["reportId"], report["changeId"], report["createdAt"], json.dumps(report)))
        db.execute("DELETE FROM reports WHERE report_id NOT IN (SELECT report_id FROM reports ORDER BY created_at DESC LIMIT 100)")


def load_report(db_path: Path, report_id: str | None = None):
    with sqlite3.connect(db_path) as db:
        db.execute("CREATE TABLE IF NOT EXISTS reports (report_id TEXT PRIMARY KEY, change_id TEXT NOT NULL, created_at TEXT NOT NULL, report_json TEXT NOT NULL)")
        if report_id:
            row = db.execute("SELECT report_json FROM reports WHERE report_id = ?", (report_id,)).fetchone()
        else:
            row = db.execute("SELECT report_json FROM reports ORDER BY created_at DESC LIMIT 1").fetchone()
    return json.loads(row[0]) if row else None


def record_experiment(request: dict[str, Any]):
    db_path = validated_store_path(request.get("storePath"))
    report = load_report(db_path, request.get("reportId"))
    if report is None:
        raise EngineError("Investigation report was not found")
    result = request.get("experiment")
    if not isinstance(result, dict) or result.get("status") not in {"confirmed_failure", "hypothesis_not_supported", "inconclusive"}:
        raise EngineError("Invalid experiment result")
    expected_fields = {"status", "startedAt", "durationMs", "exitCode", "summary", "output", "hypothesisId", "testId"}
    if set(result) != expected_fields:
        raise EngineError("Experiment result does not match the supported schema")
    if (not isinstance(result["startedAt"], str) or len(result["startedAt"]) > 64
            or type(result["durationMs"]) is not int or not 0 <= result["durationMs"] <= 180_000
            or (result["exitCode"] is not None and (type(result["exitCode"]) is not int or not -255 <= result["exitCode"] <= 255))
            or not isinstance(result["summary"], str) or not isinstance(result["output"], str)
            or not isinstance(result["hypothesisId"], str) or not isinstance(result["testId"], str)):
        raise EngineError("Experiment result contains invalid field values")
    if not any(item.get("id") == result["hypothesisId"] for item in report.get("hypotheses", [])):
        raise EngineError("Experiment references an unknown hypothesis")
    if not any(item.get("id") == result["testId"] for item in report.get("tests", [])):
        raise EngineError("Experiment references a test that was not discovered in this report")
    # Never persist executable arguments, environment, or arbitrary repository/model output fields.
    safe_result = {key: result.get(key) for key in ("status", "startedAt", "durationMs", "exitCode", "summary", "output", "hypothesisId", "testId")}
    safe_result["summary"] = str(safe_result.get("summary", ""))[:500]
    safe_result["output"] = str(safe_result.get("output", ""))[:12000]
    report.setdefault("experiments", []).append(safe_result)
    selected = next((item for item in report.get("hypotheses", []) if item.get("id") == safe_result.get("hypothesisId")), None)
    if selected is not None:
        selected["validationStatus"] = safe_result["status"]
    statuses = [item.get("validationStatus", "not_tested") for item in report.get("hypotheses", [])]
    if "confirmed_failure" in statuses:
        report["status"] = "confirmed_failure"
    elif statuses and all(status == "hypothesis_not_supported" for status in statuses):
        report["status"] = "hypothesis_not_supported"
    elif "inconclusive" in statuses:
        report["status"] = "inconclusive"
    elif "hypothesis_not_supported" in statuses:
        report["status"] = "potential_failure"
    else:
        report["status"] = "not_tested"
    with sqlite3.connect(db_path) as db:
        db.execute("UPDATE reports SET report_json = ? WHERE report_id = ?", (json.dumps(report), report["reportId"]))
    return report


def main():
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        raise EngineError("Request exceeded the size limit")
    request = json.loads(raw)
    if not isinstance(request, dict):
        raise EngineError("Request must be an object")
    action = request.get("action")
    if action == "analyze":
        response = analyze(request)
    elif action == "latest":
        response = {"report": load_report(validated_store_path(request.get("storePath")))}
    elif action == "recordExperiment":
        response = record_experiment(request)
    else:
        raise EngineError("Unsupported engine action")
    sys.stdout.write(json.dumps(response, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except (EngineError, json.JSONDecodeError, OSError, sqlite3.Error) as error:
        sys.stderr.write(f"FailureLens engine error: {type(error).__name__}\n")
        sys.stdout.write(json.dumps({"error": str(error)[:500]}))
        sys.exit(2)
