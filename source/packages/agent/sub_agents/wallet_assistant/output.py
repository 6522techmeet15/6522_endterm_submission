"""What the wallet assistant returns."""

from agent_core import TextOutput


class WalletAssistantOutput(TextOutput):
    """A free-text chat reply. Approval cards and warnings are drawn by the page from tool
    results, never from this text."""
