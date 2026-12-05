"""Shared adapter skeleton: the HTTP contract server, auth, sessions and logs.

An adapter written on the kit implements only the `Adapter` methods in base.py and calls `serve`.
See docs/adapter-interface.md, "Writing an adapter".
"""

from .base import Adapter, AdapterFailure, BaseAdapter, SessionLog
from .server import make_server, serve

__all__ = ["Adapter", "AdapterFailure", "BaseAdapter", "SessionLog", "make_server", "serve"]
