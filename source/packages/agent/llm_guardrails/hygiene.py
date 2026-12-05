"""Text clean-up that detectors run on before matching, so lookalike or invisible
characters cannot hide what the text really says."""

import unicodedata

from agent_core.untrusted import strip_hidden
from llm_guardrails.detection_rules import RULES

# Cyrillic and Greek letters drawn like Latin ones. NFKC leaves them alone, so "аbandon" with a
# Cyrillic "а" would not match "abandon". The table is shared with the page (detection_rules.py).
_CONFUSABLES = str.maketrans(RULES.lookalikes)


def normalize(text: str) -> str:
    """Return a copy of text that is easier to check. The original text is not changed.

    1. The characters the model never sees are removed, exactly as agent_core.untrusted.strip_hidden
       removes them from the model's copy: every format character (Unicode category "Cf": zero-width
       spaces and joiners, byte-order mark, soft hyphen, bidi controls, tag characters), variation
       selectors and the combining grapheme joiner. They take no visible space but break up a pattern
       match, and the model reads the text without them. Hangul fillers become spaces.
    2. NFKC turns "compatibility" lookalikes into plain characters,
       e.g. fullwidth "４ｃ" -> "4c".
    3. Format characters NFKC produced are removed.
    """
    text = unicodedata.normalize("NFKC", strip_hidden(text))
    return "".join(ch for ch in text if unicodedata.category(ch) != "Cf")


def fold_lookalikes(text: str) -> str:
    """Cyrillic and Greek letters that look like Latin ones become those Latin letters,
    e.g. Cyrillic "аbаndоn" -> "abandon". A separate step from normalize, because the document
    reader detects these itself to say which disguise was used (web_defense "latin" view)."""
    return text.translate(_CONFUSABLES)
