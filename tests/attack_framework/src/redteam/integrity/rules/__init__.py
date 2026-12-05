"""Tamper rules: one module per topic, each rule a class registered with `@RULES.register()`.

`tamper.rules()` imports every module here, so adding a rule is adding a class (in a new module or an existing
one) and its scenario YAML in `integrity/data/scenarios/`. The rule's `harm` must be a kind registered in
`integrity/judge.py` (HARMS); a new kind of harm is one more registered entry there. See
docs/redteam/framework.md.
"""
