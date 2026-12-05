"""Tests use the committed ethps.toml only, never a developer's ethps.local.toml.

Many tests upload more documents through one server than a person would in a minute, so the suite
runs with the documents-per-minute limit at its highest allowed value; test_rate_limit.py sets it low.
"""

import os

import pytest

os.environ["ETHPS_IGNORE_LOCAL_SETTINGS"] = "1"
os.environ["ETHPS_DOCUMENTS_PER_MIN"] = "120"
# Most link tests use short pages, which would otherwise be opened in a browser (#305); the tests of that
# path (test_javascript_pages.py) turn it on themselves.
os.environ["ETHPS_READER_JAVASCRIPT"] = "0"

# CI sets READER_TESTS_REQUIRE (comma-separated: wasm, bwrap, container) so the sandbox tests cannot
# quietly skip there: a listed level that is missing stops the run before any test. On a laptop it is
# unset and those tests skip as before (#106).
REQUIRE_ENV = "READER_TESTS_REQUIRE"


def missing_levels(required: set[str]) -> list[str]:
    from reader import sandbox, wasm  # after the settings variables above are set

    checks = {
        "wasm": lambda: (rt := wasm.runtime_dir()) is not None and wasm.tree_sha256(rt) == wasm.RUNTIME_TREE_SHA256,
        "bwrap": sandbox._bwrap_available,
        "container": lambda: sandbox._container_cli() is not None,
    }
    unknown = sorted(required - checks.keys())
    if unknown:
        return [f"{name} (unknown level; use {', '.join(checks)})" for name in unknown]
    return [name for name in sorted(required) if not checks[name]()]


def pytest_configure(config):
    if hasattr(config, "workerinput"):  # pytest-xdist worker: the controller already checked
        return
    required = {p.strip() for p in os.environ.get(REQUIRE_ENV, "").split(",") if p.strip()}
    missing = missing_levels(required) if required else []
    if missing:
        raise pytest.UsageError(
            f"{REQUIRE_ENV} lists sandbox levels that are not available here: {', '.join(missing)}. "
            "wasm: run scripts/install_wasm_runtime.py; bwrap: install bubblewrap "
            "with unprivileged user namespaces allowed; container: build the image (see the Dockerfile)."
        )


@pytest.fixture(autouse=True)
def _no_socks_user_name_probe(monkeypatch):
    """No test asks a real proxy whether it takes SOCKS user names (#259): a Tor running on the
    developer's machine would change the proxy addresses the tests expect."""
    from agent_core.providers import egress

    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: False)
