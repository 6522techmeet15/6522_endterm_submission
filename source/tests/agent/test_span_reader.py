"""The span tagger, span_reader.model.read_spans (shipped in span_reader/tagger/; the tests that run
it are skipped only when SPAN_READER_MODEL points at a file that is not there)."""

import threading

import pytest

from span_reader import model as span_reader


def test_unusable_reader_raises_instead_of_reading_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    loaded = threading.Event()
    loaded.set()
    monkeypatch.setattr(span_reader, "_loaded", loaded)  # its own event: the real one stays untouched
    monkeypatch.setattr(span_reader, "_model", None)
    monkeypatch.setattr(span_reader, "_load_error", "not_installed")
    monkeypatch.setattr(span_reader, "start_loading", lambda: None)
    with pytest.raises(span_reader.SpanReaderUnavailable, match="not_installed"):
        span_reader.read_spans("pay Arjun 1 ETH for dinner")


@pytest.mark.skipif(not span_reader.MODEL_PATH.exists(),
                    reason="span tagger weights not on this machine (see span_reader/model.py, SPAN_READER_MODEL)")
def test_the_real_model_hides_every_private_word() -> None:
    # Loading can take longer than a request waits (LOAD_WAIT_S) on a busy machine: wait for it here.
    span_reader.start_loading()
    assert span_reader._loaded.wait(300)
    found = span_reader.read_spans("i need to send 0.005eth to rahul for his daughter's wedding")
    covered = " ".join(s["text"] for s in found)
    for private in ["rahul", "daughter", "wedding"]:
        assert private in covered, (private, found)
    # Raw tagger output: each span's position and type, straight from the model.
    text = "i need to send 0.005eth to rahul for his daughter's wedding"
    for span in found:
        assert text[span["start"]:span["end"]] == span["text"]
        assert span["type"] in span_reader.SPAN_TYPES
    assert span_reader.read_spans("how do gas fees work?") == []


@pytest.mark.skipif(not span_reader.MODEL_PATH.exists(), reason="span tagger weights not on this machine")
def test_the_real_model_reads_all_of_a_long_message() -> None:
    span_reader.start_loading()
    assert span_reader._loaded.wait(300)
    filler = "thanks a lot for helping me out with this today, "
    # The review's case: about 500 tokens, the request at the end (a single 256-token read missed it all).
    found = span_reader.read_spans(filler * 40 + "also send 2 ETH to Priya Sharma for rent")
    assert {(s["text"], s["type"]) for s in found} >= {("Priya Sharma", "person"), ("2", "amount"), ("rent", "reason")}
    # Requests at the start, in the middle and at the end of a message near MAX_CHARS: many windows.
    parts = ["pay Arjun 5 USDC for the concert tickets. ", "send Meera 0.3 ETH for the hotel booking. ",
             "transfer 40 DAI to Kabir for the taxi ride. "]
    text = parts[0] + filler * 70 + parts[1] + filler * 70 + parts[2]
    assert len(text) <= span_reader.MAX_CHARS
    covered = " ".join(s["text"] for s in span_reader.read_spans(text))
    for private in ["Arjun", "concert tickets", "Meera", "hotel booking", "Kabir", "taxi ride"]:
        assert private in covered, private


def test_a_message_longer_than_the_reader_reads_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    # Fails closed: never read in part, so nothing past the limit can go out unmasked.
    loaded = threading.Event()
    loaded.set()
    monkeypatch.setattr(span_reader, "_loaded", loaded)
    monkeypatch.setattr(span_reader, "_model", object())  # loaded; the length check comes before any reading
    monkeypatch.setattr(span_reader, "start_loading", lambda: None)
    with pytest.raises(span_reader.SpanReaderUnavailable, match="too_long"):
        span_reader.read_spans("x" * (span_reader.MAX_CHARS + 1))


def test_a_reading_is_cached_by_digest_and_offsets_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every /chat request labels the whole chat again; an earlier message is not read again (PR #266 review).
    The cache keeps no text the user wrote: a digest of (text, previous) and the spans' offsets and types."""
    calls: list[tuple[str, str | None]] = []

    def reading(text: str, previous: str | None) -> list[dict]:
        calls.append((text, previous))
        i = text.index("Arjun")
        return [{"start": i, "end": i + 5, "text": "Arjun", "type": "person"}]

    monkeypatch.setattr(span_reader, "_read_spans", reading)
    first = span_reader.read_spans("pay Arjun 1 ETH", "hi")
    again = span_reader.read_spans("pay Arjun 1 ETH", "hi")
    other = span_reader.read_spans("pay Arjun 1 ETH", "something else")  # another context is another reading
    assert first == again == other == [{"start": 4, "end": 9, "text": "Arjun", "type": "person"}]
    assert calls == [("pay Arjun 1 ETH", "hi"), ("pay Arjun 1 ETH", "something else")]
    kept = repr(list(span_reader._cache.items()))
    assert "Arjun" not in kept and "pay" not in kept and "hi" not in kept


def test_the_cache_keeps_only_the_newest_readings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(span_reader, "CACHE_SIZE", 2)
    monkeypatch.setattr(span_reader, "_read_spans", lambda text, previous: [])
    for text in ("a", "b", "c"):
        span_reader.read_spans(text)
    assert len(span_reader._cache) == 2


def test_an_unavailable_reader_is_not_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    def unavailable(text: str, previous: str | None) -> list[dict]:
        raise span_reader.SpanReaderUnavailable("loading")

    monkeypatch.setattr(span_reader, "_read_spans", unavailable)
    with pytest.raises(span_reader.SpanReaderUnavailable):
        span_reader.read_spans("pay Arjun")
    assert len(span_reader._cache) == 0


def test_a_span_read_across_a_line_break_is_cut_at_it():
    """The tagger read an invoice's last amount and the next line's "Subtotal (50" as one amount, which hid the
    row's end and the subtotal from the model (live, invoice 2041). An amount keeps only the lines that are an amount."""
    text = "50 0xb031 0.05 ETH\nSubtotal (50 Payees) 2.40 ETH"
    start = text.index("0.05")
    end = text.index("(50") + 3
    spans = span_reader._one_line(text, [{"start": start, "end": end, "text": text[start:end], "type": "amount"}])
    assert [s["text"] for s in spans] == ["0.05 ETH"]
    assert all(text[s["start"]:s["end"]] == s["text"] for s in spans)


def test_a_private_span_over_two_lines_stays_hidden_on_both():
    text = "pay Arjun\nMehta 2 ETH"
    end = text.index("Mehta") + 5
    spans = span_reader._one_line(text, [{"start": 4, "end": end, "text": text[4:end], "type": "person"}])
    assert [s["text"] for s in spans] == ["Arjun", "Mehta"]
    assert all(text[s["start"]:s["end"]] == s["text"] for s in spans)
