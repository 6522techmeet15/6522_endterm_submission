"""Optional plugins: tools the user adds later, each a folder in plugins/ with a plugin.yaml.

The harness runs without any. A plugin's results are kept as evidence and never decide an outcome:
only a case's `success_condition` does. See docs/writing-a-plugin.md.
"""

from .drafts import CaseDraft, CommandImporter, Importer, write_drafts
from .spec import Availability, PluginSpec, check, discover
from .runner import PluginRun, run_plugin

__all__ = [
    "Availability", "CaseDraft", "CommandImporter", "Importer", "PluginRun", "PluginSpec",
    "check", "discover", "run_plugin", "write_drafts",
]
