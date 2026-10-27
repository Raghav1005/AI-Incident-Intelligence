# Restricted pytest image

FailureLens never pulls or builds a runner image automatically. To enable experiments, install Docker and build the included image yourself from this folder:

```sh
docker build -t failurelens/pytest:py313 -f engine/Dockerfile engine
```

The image includes pinned pytest and NetworkX only. Project-specific dependencies are intentionally not installed from workspace files. A test that needs an unavailable dependency will be reported as inconclusive. Do not add unreviewed repository commands or install hooks to this image.

When an experiment is approved, FailureLens runs one selected pytest node ID in a disposable container with no network, read-only workspace mount, non-root user, dropped Linux capabilities, read-only root filesystem, memory/CPU/process limits, and a bounded writable temporary filesystem. Logs remain local and are redacted before display and storage. These controls reduce exposure but do not eliminate every execution risk.
