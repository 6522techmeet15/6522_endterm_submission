"""Tools the wallet assistant may call. Tools live in llm_tools/; this file only picks them.

All of these are browser tools: the model sees their specs, and apps/web runs them against
the user's connected wallet through the access layer.
"""

from llm_tools.browser import contract_tools

TOOLS = tuple(contract_tools())
