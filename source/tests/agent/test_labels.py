"""Labels for private values (span_reader/contacts.py and labels.py): saved contacts found by code, ENS
names, the span tagger's spans, and one label per value for a whole chat."""

import pytest

from span_reader.contacts import find_contacts, word_fit
from span_reader.labels import ChatLabels, amount_key, redact


def found(text: str, contacts: list[str]) -> list[str]:
    """Each match as "rahul=Rahul" (exact), "rahol~close" or "priya~shared"."""
    return [f"{m.text}={m.contact}" if m.match == "exact" else f"{m.text}~{m.match}" for m in find_contacts(text, contacts)]


# --- contacts -------------------------------------------------------------------------------------


@pytest.mark.parametrize("written", ["rahul", "Rahul", "RAHUL", "Rahul's", "Rahul’s", "rahuls", "Rāhul"])
def test_every_exact_form_is_the_contact(written: str) -> None:
    assert found(f"send 1 eth to {written} now", ["Rahul"]) == [f"{written}=Rahul"]


@pytest.mark.parametrize("written", ["rahl", "rahol", "rauhl", "rahull", "rahu"])
def test_a_typo_is_hidden_but_names_no_contact(written: str) -> None:
    assert found(f"pay {written} 2 usdc", ["Rahul"]) == [f"{written}~close"]


def test_finds_every_mention_also_where_the_tagger_found_none() -> None:
    assert found("send rahuls share to rahul", ["Rahul"]) == ["rahuls=Rahul", "rahul=Rahul"]
    assert found("send 1 eth to rahul. rahuls wallet is empty", ["Rahul"]) == ["rahul=Rahul", "rahuls=Rahul"]


def test_names_of_four_letters_or_fewer_match_exactly_only() -> None:
    assert found("send it to tom, same as tom's", ["Tom"]) == ["tom=Tom", "tom's=Tom"]
    assert found("i admit it was the same amount to all of them", ["Amit", "Sam", "Ali"]) == []
    assert found("amits share", ["Amit"]) == ["amits=Amit"]


def test_a_typo_keeps_the_first_letter() -> None:
    assert found("pay mohan and rohn", ["Rohan"]) == ["rohn~close"]


def test_two_typos_from_eight_letters() -> None:
    assert found("pay venkatsh and venktsh", ["Venkatesh"]) == ["venkatsh~close", "venktsh~close"]
    assert found("pay vnktsh", ["Venkatesh"]) == []


def test_a_full_name_is_one_span() -> None:
    assert found("pay Priya Sharma 2 eth", ["Priya Sharma"]) == ["Priya Sharma=Priya Sharma"]
    assert found("pay priya   sharma 2 eth", ["Priya Sharma"]) == ["priya   sharma=Priya Sharma"]
    assert found("pay priya and later sharma", ["Priya Sharma"]) == ["priya=Priya Sharma", "sharma=Priya Sharma"]


def test_a_word_several_contacts_share_names_none_of_them() -> None:
    two = ["Priya Sharma", "Priya Patel"]
    assert found("pay priya 2 eth", two) == ["priya~shared"]
    assert found("pay Priya Patel 2 eth", two) == ["Priya Patel=Priya Patel"]
    assert found("pay rahul", ["Rahul", "rahul"]) == ["rahul~shared"]


def test_a_whole_saved_name_wins_over_a_word_of_another() -> None:
    assert found("pay rahul", ["Rahul Sharma", "Rahul"]) == ["rahul=Rahul"]


def test_numbers_in_a_name_match_exactly_only() -> None:
    assert found("pay acount6 and acount7", ["Acount6"]) == ["acount6=Acount6"]


def test_a_number_alone_names_no_contact_but_words_in_a_row_are_one_span() -> None:
    assert found("send 6 eth, or 0.6", ["my account 6"]) == []
    assert found("pay 0.0001eth to acount 6", ["my account 6"]) == ["acount 6~close"]
    assert found("pay account 6 now", ["my account 6"]) == ["account 6=my account 6"]
    assert found("pay my account 6 now", ["my account 6"]) == ["my account 6=my account 6"]


def test_a_name_with_punctuation_matches_whole_and_never_cuts_a_number() -> None:
    assert found("Pay rent 0.0005 to priya", ["Rent 0.0005", "Priya"]) == ["rent 0.0005=Rent 0.0005", "priya=Priya"]
    # One word of a name still names the contact (as "priya" does Priya Sharma), but never "rent 0" of 0.0007.
    assert found("Pay rent 0.0007 to priya", ["Rent 0.0005", "Priya"]) == ["rent=Rent 0.0005", "priya=Priya"]
    assert found("send 10.5 eth", ["Account 10"]) == []


def test_word_fit() -> None:
    assert word_fit("rahul", "rahul") == "exact"
    assert word_fit("rahuls", "rahul") == "exact"
    assert word_fit("rahol", "rahul") == "close"
    assert word_fit("same", "sam") is None
    assert word_fit("to", "tom") is None


# --- labels ---------------------------------------------------------------------------------------


def tagged(text: str, *spans: tuple) -> list[dict]:
    """Tagger spans for the given texts, at their first place in `text` (or after `from`)."""
    out = []
    for value, kind, *rest in spans:
        start = text.index(value, rest[0] if rest else 0)
        out.append({"start": start, "end": start + len(value), "text": value, "type": kind})
    return out


def shown(spans) -> list[str]:
    return [f"{s.text}={s.label}" for s in spans]


def test_contacts_ens_and_tagger_spans_one_value_one_label() -> None:
    text = "pay rahul 2 ETH and priya 0.5 ETH, then send rahul another 2 ETH at 3:02pm"
    tagger = tagged(text, ("rahul", "person"), ("2", "amount"), ("priya", "person"), ("0.5", "amount"),
                    ("rahul another", "person", 30), ("2", "amount", 50), ("3:02pm", "time"))  # fmt: skip
    assert shown(ChatLabels().label(text, ["Rahul", "Priya Sharma"], tagger)) == [
        "rahul=contact_1", "2=amount_1", "priya=contact_2", "0.5=amount_2", "rahul=contact_1", "2=amount_1", "3:02pm=time_1",
    ]  # fmt: skip


def test_contacts_the_tagger_missed_are_labelled() -> None:
    spans = ChatLabels().label("send rahuls share to rahul", ["Rahul"], [])
    assert [(s.text, s.label, s.source, s.contact) for s in spans] == [
        ("rahuls", "contact_1", "contact", "Rahul"), ("rahul", "contact_1", "contact", "Rahul"),
    ]  # fmt: skip


def test_labels_hold_across_the_chat_numbered_by_first_appearance() -> None:
    labels = ChatLabels()
    first = "send 2 eth to rahul"
    labels.label(first, ["Rahul"], tagged(first, ("2", "amount"), ("rahul", "person")))
    second = "and 2 eth to Rahul's brother, 1,000 usdc to kiran"
    tagger = tagged(second, ("2", "amount"), ("Rahul's", "person"), ("1,000", "amount"), ("kiran", "person"))
    assert shown(labels.label(second, ["Rahul"], tagger)) == ["2=amount_1", "Rahul's=contact_1", "1,000=amount_2", "kiran=person_1"]


@pytest.mark.parametrize(
    ("written", "key"),
    [("0.05", "0.05"), ("0.050", "0.05"), (".05", "0.05"), ("1,000", "1000"), ("1,250.50", "1250.5"), ("007", "7"),
     ("10.0", "10"), ("0", "0"), ("0,055", "0,055"), ("twenty", "twenty"), ("$20", "$20"), ("1e-05", "1e-05")],
)  # fmt: skip
def test_an_amount_is_keyed_by_its_value_not_its_spelling(written: str, key: str) -> None:
    """A decimal comma ("0,055"), words and anything else keep their own spelling as key."""
    assert amount_key(written) == key


def test_one_amount_written_differently_gets_one_label() -> None:
    text = "send 0.05 eth to rahul, then 0.050 eth and .05 eth to priya, and 0.5 to kiran"
    tagger = tagged(text, ("0.05", "amount"), ("0.050", "amount"), (".05", "amount", text.index(" .05")), ("0.5", "amount"))
    assert [s for s in shown(ChatLabels().label(text, [], tagger)) if "amount" in s] == [
        "0.05=amount_1", "0.050=amount_1", ".05=amount_1", "0.5=amount_2",
    ]  # fmt: skip


def test_an_ens_name_wins_over_a_contact() -> None:
    text = "send 1 eth to rahul.eth, not rahul"
    assert shown(ChatLabels().label(text, ["Rahul"], tagged(text, ("1", "amount"), ("rahul.eth", "username")))) == [
        "1=amount_1", "rahul.eth=ens_1", "rahul=contact_1",
    ]  # fmt: skip


def test_a_typo_of_a_contact_gets_a_person_label_never_the_contacts() -> None:
    labels = ChatLabels()
    assert shown(labels.label("pay rahol 1 eth", ["Rahul"], [])) == ["rahol=person_1"]
    assert shown(labels.label("rahul and rahol again", ["Rahul"], [])) == ["rahul=contact_1", "rahol=person_1"]


def test_a_tagger_span_that_overlaps_a_contact_is_dropped() -> None:
    text = "pay rahul bhai 1 eth for Rahul's birthday"
    tagger = tagged(text, ("rahul bhai", "person"), ("1", "amount"), ("Rahul's birthday", "reason"))
    assert shown(ChatLabels().label(text, ["Rahul"], tagger)) == ["rahul=contact_1", "1=amount_1", "Rahul's=contact_1"]


def person(labels: ChatLabels, name: str) -> str:
    text = f"pay {name} 1 eth"
    return labels.label(text, [], tagged(text, (name, "person")))[0].label


def test_one_word_and_a_longer_name_are_one_person_when_only_one_fits() -> None:
    labels = ChatLabels()
    assert [person(labels, n) for n in ["Kiran Rao", "kiran", "Rao", "Kiran Rao's"]] == ["person_1"] * 4
    labels = ChatLabels()
    assert [person(labels, n) for n in ["kiran", "Kiran Rao"]] == ["person_1"] * 2


def test_a_word_two_known_people_fit_gets_a_label_of_its_own() -> None:
    labels = ChatLabels()
    assert [person(labels, n) for n in ["kiran", "Kiran Rao", "Kiran Mehta", "kiran", "Kiran"]] == [
        "person_1", "person_1", "person_2", "person_3", "person_3",
    ]  # fmt: skip


# --- redaction ------------------------------------------------------------------------------------


def test_values_the_model_uses_are_numbered_the_rest_only_hidden() -> None:
    text = (
        "Pay rahul 0.01 eth for his wedding. also, pay rahul 0.02 eth for his sister's wedding. also, pay priya "
        "0.01 eth for her anniversary, and we might consider paying john. My phone number is 987654321, email abcdef@gmail.com"
    )  # fmt: skip
    spans = tagged(
        text, ("0.01", "amount"), ("wedding", "reason"), ("0.02", "amount", 40), ("his sister's wedding", "reason"),
        ("0.01", "amount", 90), ("her anniversary", "reason"), ("john", "person"), ("987654321", "phone"),
        ("abcdef@gmail.com", "email"),
    )  # fmt: skip
    assert redact(text, ChatLabels().label(text, ["Rahul", "Priya"], spans)) == (
        "Pay <CONTACT_1> <AMT_1> eth for his [REASON]. also, pay <CONTACT_1> <AMT_2> eth for [REASON]. also, pay "
        "<CONTACT_2> <AMT_1> eth for [REASON], and we might consider paying <PERSON_1>. My phone number is "
        "[PHONE_NUMBER], email [EMAIL_ADDRESS]"
    )  # fmt: skip


WALLET = "0x" + "aB" * 20


def test_wallet_addresses_are_numbered_street_addresses_only_hidden() -> None:
    text = f"send 1 eth to {WALLET} at 5pm, then to {WALLET.lower()}. I live at 12 MG Road"
    spans = tagged(text, ("1", "amount"), ("5pm", "time"), ("12 MG Road", "address"))
    assert redact(text, ChatLabels().label(text, [], spans)) == (
        "send <AMT_1> eth to <ADDRESS_1> at <TIME_1>, then to <ADDRESS_1>. I live at [STREET_ADDRESS]"
    )


def test_a_private_key_or_a_longer_hex_is_no_wallet_address() -> None:
    for text in [f"key 0x{'ab' * 32}", f"{WALLET}ff", f"x{WALLET}"]:
        assert ChatLabels().label(text, [], []) == []


def test_of_overlapping_tagger_spans_the_longest_is_taken() -> None:
    # The tagger can give "0" and "0.4" for one amount; "0" alone would leave ".4" visible.
    text = "send 0.4 eth"
    assert shown(ChatLabels().label(text, [], tagged(text, ("0", "amount"), ("0.4", "amount")))) == ["0.4=amount_1"]
