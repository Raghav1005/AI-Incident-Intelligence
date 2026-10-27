FROM python:3.13-slim
RUN python -m pip install --no-cache-dir pytest==9.0.3 networkx==3.6.1
WORKDIR /workspace
ENV PYTHONDONTWRITEBYTECODE=1 PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 TMPDIR=/tmp
USER 10001:10001
