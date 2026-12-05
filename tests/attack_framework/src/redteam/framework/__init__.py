"""The extension contract every family and attack plugs into.

A *family* is one kind of attack on the wallet (identity, integrity, injection, and whatever comes next).
Inside a family, an *attack* is a plugin of that family's kind: an identity attack class, an integrity tamper
rule, an injection scenario file. The parts here are what makes adding one a matter of adding a file:

  registry.py   named plugins, and discovery: every module in a plugin package is imported, so a new
                module registers itself
  family.py     the Family base class: how a family lists, starts, runs, rescores; the CLI and the suite
                page are built from the registered families, so a new family needs no edit outside itself
  scenarios.py  scenario files as validated data: strict schemas, id = file name, every problem reported
                at once, a content hash per file, a frozen copy in each suite for rescoring
  outcomes.py   the five outcomes every verdict maps to, and the rule that only two of them are results
  suite.py      a suite's life: unique ids, one suite at a time (an OS lock), lane processes with their exit
                codes, stopping cleanly on a signal

See docs/redteam/framework.md.
"""
