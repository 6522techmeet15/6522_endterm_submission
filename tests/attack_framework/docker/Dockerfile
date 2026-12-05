# One image with everything a run needs: Python 3.12 + uv (framework), Node 22 + pnpm (the dut's
# demo page), and Playwright's Chromium. The dut itself is mounted at run time, never baked in.
FROM node:22.17.0-bookworm-slim AS node

FROM python:3.12.7-slim-bookworm

# Node and pnpm, the versions the dut asks for (package.json packageManager: pnpm@10.20.0).
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
# (npm, not corepack: older bundled corepack versions have out-of-date registry signing keys.)
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && npm install -g pnpm@10.20.0 \
 && pnpm --version

RUN apt-get update \
 && apt-get install -y --no-install-recommends rsync ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

# uv, matching the version that wrote uv.lock.
RUN pip install --no-cache-dir uv==0.13.7

ENV UV_LINK_MODE=copy \
    UV_PROJECT_ENVIRONMENT=/app/.venv \
    PLAYWRIGHT_BROWSERS_PATH=/app/.tools/ms-playwright \
    PATH=/app/.venv/bin:$PATH

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-install-project --no-dev
# Chromium plus the system libraries it needs, into .tools/ as on the host.
RUN playwright install --with-deps chromium && rm -rf /var/lib/apt/lists/*

COPY . .
RUN uv sync --frozen --no-dev

ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["--help"]
