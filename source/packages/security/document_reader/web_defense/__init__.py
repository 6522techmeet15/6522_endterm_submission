"""Link-injection defence work for issue #13, kept apart from ``reader/`` so it merges easily.

It uses the reader's code but does not change it. ``corpus`` builds attack and harmless pages
from ``tests/malicious_external_content/web_injection/corpus``; ``runner`` measures the reader's verdicts on them.
"""
