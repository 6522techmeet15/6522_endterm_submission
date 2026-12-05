"""The private-address guard for fetching a typed link: every address a host resolves to must be public,
and a name sent through a proxy must look public. Links inside documents are never fetched."""

from __future__ import annotations

import ipaddress
import re
import socket
import threading

DNS_TIMEOUT_S = 10.0

_BLOCKED_NETS = tuple(ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.168.0.0/16", "::1/128", "::/128", "fc00::/7", "fe80::/10",
))
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


class BlockedTarget(Exception):
    """The host resolves to a loopback, private, link-local or otherwise non-public address."""


def _resolve(host: str) -> list[str]:
    """Every A/AAAA address of ``host`` (IP literals resolve to themselves)."""
    infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    return [str(info[4][0]).split("%", 1)[0] for info in infos]


def _blocked(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address):
        embedded = ip.ipv4_mapped or ip.sixtofour or (ip.teredo[1] if ip.teredo else None)
        if embedded is None and ip in _NAT64:
            embedded = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        if embedded is not None and _blocked(str(embedded)):
            return True
    return (
        any(ip in net for net in _BLOCKED_NETS if ip.version == net.version)
        or not ip.is_global
        or ip.is_multicast
    )


def _resolve_within(host: str, timeout: float) -> list[str]:
    """``_resolve`` in a daemon thread; ``OSError`` if it takes longer than ``timeout``."""
    result: list = []

    def run() -> None:
        try:
            result.append(_resolve(host))
        except BaseException as exc:  # noqa: BLE001 - re-raised below as OSError
            result.append(exc)

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(timeout)
    if not result:
        # error-message-ok: internal DNS failure, mapped to a fixed fetch result
        raise OSError("dns timeout")
    if isinstance(result[0], BaseException):
        # error-message-ok: internal DNS failure, mapped to a fixed fetch result
        raise OSError("dns failed") from result[0]
    return result[0]


def public_addresses(host: str, timeout: float = DNS_TIMEOUT_S) -> list[str]:
    """Resolve once (bounded by ``timeout``); raise ``BlockedTarget`` if ANY address
    is non-public, ``OSError`` if resolution fails, times out or finds nothing."""
    try:
        addresses = [str(ipaddress.ip_address(host.strip("[]")))]  # literal: no DNS
    except ValueError:
        addresses = _resolve_within(host, timeout)
    if not addresses:
        # error-message-ok: internal DNS failure, mapped to a fixed fetch result
        raise OSError("no addresses")
    if any(_blocked(a) for a in addresses):
        # error-message-ok: internal guard failure, mapped to the fixed private-target result
        raise BlockedTarget("non-public address")
    return addresses


def assert_public(host: str) -> None:
    public_addresses(host)


#: Names for this machine or a local network. Through a proxy the name is looked up at the proxy
#: (Tor: the exit relay), not here, so these are refused by their form. ``.onion`` too: links to
#: Tor's own sites are not supported.
_LOCAL_SUFFIXES = (".localhost", ".local", ".localdomain", ".internal", ".intranet", ".lan",
                   ".home", ".home.arpa", ".corp", ".onion")
_NUMERIC_LABEL = re.compile(r"^(0x[0-9a-f]*|[0-9]+)$")


def assert_proxiable(host: str) -> None:
    """For a fetch through a proxy: ``BlockedTarget`` unless ``host`` is a public IP address or a
    name that looks public. No DNS lookup here: that would tell this computer's DNS server the site.
    Numeric forms such as ``127.1`` or ``0x7f000001`` (which some resolvers read as addresses),
    one-word names and local suffixes are refused."""
    name = host.strip("[]").rstrip(".").lower()
    try:
        ipaddress.ip_address(name)
    except ValueError:
        labels = name.split(".")
        if (len(labels) < 2 or not all(labels) or name == "localhost"
                or name.endswith(_LOCAL_SUFFIXES) or _NUMERIC_LABEL.match(labels[-1])):
            raise BlockedTarget("non-public name") from None
        return
    if _blocked(name):
        # error-message-ok: internal guard failure, mapped to the fixed private-target result
        raise BlockedTarget("non-public address")
