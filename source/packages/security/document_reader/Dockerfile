# Quarantine image for the document reader worker (container isolation level).
#
# Build from the REPO ROOT (the worker also needs packages/agent/llm_guardrails,
# packages/agent/agent_core, which llm_guardrails.injection imports, and the detection
# rules in packages/contracts/detection, which llm_guardrails.hygiene reads):
#   docker build -t ethps-document-reader:dev -f packages/security/document_reader/Dockerfile .
# (podman build accepts the same arguments.)
#
# reader/sandbox.py only uses this level when the image already exists locally;
# it never pulls or builds it. It runs the container with --network none (PDF
# jobs), --read-only, --tmpfs /tmp, --memory (ethps.toml document_reader.sandbox.memory_limit_mb,
# 512 MB), --pids-limit 64 and the input
# directory mounted read-only at /input.
FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.8.0 /uv /usr/local/bin/uv

ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON=/usr/local/bin/python3 \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1

WORKDIR /app
COPY packages/security/document_reader/pyproject.toml packages/security/document_reader/uv.lock ./
RUN uv sync --frozen --no-dev && rm /usr/local/bin/uv

# Code is root-owned, so the non-root user can read but not change it.
COPY packages/security/document_reader/reader/ /app/reader/
COPY packages/agent/agent_core/ /app/agent/agent_core/
COPY packages/agent/llm_guardrails/ /app/agent/llm_guardrails/
COPY packages/contracts/detection/ /app/contracts/detection/

RUN useradd --system --no-create-home --uid 10001 reader
USER 10001

ENV PYTHONPATH=/app:/app/agent \
    PYTHONIOENCODING=utf-8 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /tmp
ENTRYPOINT ["/opt/venv/bin/python", "-s", "-P", "-m", "reader.worker"]
