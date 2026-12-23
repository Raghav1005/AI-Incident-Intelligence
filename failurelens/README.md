# FailureLens

FailureLens is a local-first VS Code extension for evidence-driven review of Python changes. It links the current Git diff to changed functions, likely local callers, candidate pytest cases, rule-based failure hypotheses, and an auditable local report. Findings are review prompts; static analysis does not prove a defect.

## MVP workflow

1. Open a trusted Python Git workspace in VS Code.
2. Run **FailureLens: Analyze Changes**. FailureLens reads the diff through VS Code's built-in Git API and invokes its bundled Python AST engine. It does not run Git or shell commands.
3. Inspect changed symbols, inferred impact, candidate tests, potential failure scenarios, and validation limitations in the FailureLens Explorer view and report document.
4. Run **FailureLens: Run Experiment** to select one hypothesis and one discovered pytest node. A modal approval is required before starting Docker.
5. Review the experiment result, source evidence, and unresolved limitations in **FailureLens: Review Results**.

Analysis requires a trusted workspace and Python 3.10+ with NetworkX available to `python` on PATH. Python content is analyzed locally; FailureLens does not transmit source code or use an AI provider. Reports and experiment metadata are stored in a per-workspace SQLite database under VS Code extension global storage, outside the repository.

## Security and experiment behavior

- Repository content is parsed as data. The analysis engine does not execute source code or repository instructions.
- Python paths are checked against traversal and symlink escapes; input size and scan counts are bounded.
- The pytest runner only accepts a discovered test node ID. It uses `spawn` without a shell and never extracts commands from repository files or model output.
- Experiments require a user confirmation and an existing local image. FailureLens does not pull or build the image automatically.
- The runner container has no network, a read-only workspace mount and root filesystem, a non-root user, dropped Linux capabilities, resource limits, a 120-second timeout, and a bounded temporary filesystem. Captured output is locally redacted before storage.
- These controls reduce risk but do not eliminate every execution risk. Tests can still read workspace files visible to the container. The Docker image has only pytest and NetworkX; project-specific dependencies are not installed automatically. Missing dependencies or Docker are reported as unavailable or inconclusive.

Build the local runner image only after reviewing the included Dockerfile:

```sh
docker build -t failurelens/pytest:py313 -f engine/Dockerfile engine
```

## Current analysis

- Python AST parsing identifies changed functions and local imports.
- NetworkX records module and function edges. Local call edges are inferred from unique AST call-name matches and marked with evidence and confidence; dynamic dispatch is unresolved.
- Test discovery recognizes pytest-style functions and estimates relevance from local call and import names.
- Deterministic review prompts cover database unavailability and timeout, empty database results, HTTP dependency failures, malformed input, retry and timeout behavior, resource cleanup, and potential dependent regressions.
- Syntax and key-pattern checks run locally. Ruff, mypy, Bandit, and dependency vulnerability auditing are explicitly reported as not run; no tools are installed automatically.
- Experiment outcomes distinguish a pytest assertion failure, a passing test under tested conditions, and an inconclusive run. “Confirmed failure” means the selected pytest node failed in this run; it does not prove this diff introduced the failure. A passing test is not evidence that all failures have been eliminated.

## Build, test, package

Requires Node.js 20+, Python 3.10+, NetworkX, pytest for tests, and VS Code 1.90+.

```sh
npm install
python -m pip install -r engine/requirements.txt
python -m pip install -r engine/test-requirements.txt
npm test
npm run package
```

Install the generated package with:

```sh
code --install-extension failurelens-0.2.1.vsix
```

The package uses the local publisher ID `failurelens-local`. Publishing to the Marketplace requires the publisher's own account and ID.

## Scope and limitations

This is a deterministic MVP. There is no remote or local LLM integration, proposed-fix workflow, rollback mechanism, language-server integration, full interprocedural data-flow analysis, containerized project dependency provisioning, or completed benchmark suite. NetworkX call resolution and test relevance are heuristic. Security analyzers and dependency audit are not run. Treat each report as partial evidence and inspect the cited code and test output.
