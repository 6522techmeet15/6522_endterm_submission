"""`python -m redteam ...`: the same as the `redteam` command (the suites start lanes this way)."""

import sys

from redteam.cli import main

sys.exit(main())
