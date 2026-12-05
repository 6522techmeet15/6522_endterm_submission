"""A clock time the user wrote, as the tools take it: "8pm" -> "20:00".

The span reader hides a clock time as <TIME_n>, so the model writes a date argument as "2026-12-18T<TIME_1>"
without seeing the time. Put back as written, that is "2026-12-18T8pm", which the tools refuse (their dates are
"YYYY-MM-DD" or "YYYY-MM-DDTHH:MM"). redaction.Redacted.restore_call puts the 24-hour form back instead. dateutil
reads the time; a time it cannot read, or one without an hour ("8", which it takes as the 8th day), stays as
written, and the tool-call check run on the restored call (server.checked_restored) refuses it."""

from datetime import date, datetime, time

from dateutil import parser

# Two defaults that differ in every field: a field the text did not give comes back as the default, so the
# parses agree only on what the text gave.
_DEFAULTS = (datetime(2000, 1, 1, 0, 0), datetime(2001, 2, 2, 13, 37))


def clock(text: str) -> str | None:
    """`text` as "HH:MM" when it is a clock time with an hour and nothing else ("8pm", "8:30 p.m.", "20:00"),
    else None ("8", "noon", "evening", "18 Dec 8pm")."""
    try:
        a, b = (parser.parse(text, default=d) for d in _DEFAULTS)
    except (ValueError, OverflowError):
        return None
    if a.hour != b.hour or a.date() != _DEFAULTS[0].date() or b.date() != _DEFAULTS[1].date():
        return None  # no hour given, or a date given too
    return f"{a.hour:02d}:{a.minute:02d}"


def with_clock(value: str) -> str:
    """A date argument "YYYY-MM-DDT<time as written>" with its time in 24-hour form; anything else unchanged."""
    day, sep, when = value.partition("T")
    if not sep or not when:
        return value
    try:
        date.fromisoformat(day)
    except ValueError:
        return value
    try:
        time.fromisoformat(when)
        return value  # already a 24-hour time
    except ValueError:
        pass
    hhmm = clock(when)
    return f"{day}T{hhmm}" if hhmm else value
