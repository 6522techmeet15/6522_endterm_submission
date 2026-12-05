"""The settings source/tests/agent runs its tests with (its conftest.py: the committed ethps.toml only, no proxy
probes, no cached model readings), for the system's Python tests in this folder. Run them with
tests/_support/pytest-agent.ini."""

import tests.agent.conftest as _agent_conftest

# Its autouse fixtures, and anything it adds later.
globals().update({name: value for name, value in vars(_agent_conftest).items() if not name.startswith("__")})
