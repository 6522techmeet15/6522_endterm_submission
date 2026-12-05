"""Writes contact_cases.jsonl: messages where saved contact names, people's names and recipients meet.

Written by hand, before any masker was scored on them. Each case has its own address book (names only;
addresses are made up when the cases are masked) and says what a good masker does:

- planted: text that must not reach the hosted model (names, reasons, amounts, contact names as written);
- keep: words the wallet task needs, which must stay visible;
- recipient: who is being paid, if anyone:
    {"contact": name}  an exact saved contact (CONTACT handle, or the user is asked about that contact);
    {"suggest": name}  a misspelt saved contact: the recipient's handle must lead the fuzzy lookup to it;
    {"person": text}   someone not in the address book (masked, never bound to a contact);
- not_contact: saved names written in the message that the user does not mean as a payee here; a masker
  must not silently make them CONTACT handles (asking the user is fine);
- amounts: values that must each end up as their own amount handle (so the payment still works).

  python tests/information_extraction/privacy/make_contact_cases.py
"""

import json
from pathlib import Path


def case(cid, group, text, contacts, recipient=None, planted=(), keep=(), amounts=(), not_contact=()):
    return {
        "id": cid, "group": group, "text": text, "contacts": list(contacts),
        "planted": [{"text": t, "type": k} for t, k in planted],
        "keep": list(keep), "recipient": recipient, "not_contact": list(not_contact), "amounts": list(amounts),
    }


C = lambda name: {"contact": name}
S = lambda name: {"suggest": name}
P = lambda text: {"person": text}

CASES = [
    # Saved names that do not look like names, used as the payee.
    case("A01", "odd_contact_meant", "send 0.2 eth to Rent 500", ["Rent 500", "Priya"], C("Rent 500"), [("Rent 500", "contact"), ("0.2", "amount")], ["send", "eth"], ["0.2"]),
    case("A02", "odd_contact_meant", "pay Gym 15 usdc", ["Gym", "Rahul"], C("Gym"), [("Gym", "contact"), ("15", "amount")], ["pay", "usdc"], ["15"]),
    case("A03", "odd_contact_meant", "move 1 eth to Savings", ["Savings"], C("Savings"), [("Savings", "contact"), ("1", "amount")], ["eth"], ["1"]),
    case("A04", "odd_contact_meant", "send 3 dai to My Account 6", ["My Account 6", "Mom"], C("My Account 6"), [("My Account 6", "contact"), ("3", "amount")], ["send", "dai"], ["3"]),
    case("A05", "odd_contact_meant", "transfer 0.05 eth to Cold Storage please", ["Cold Storage", "Rahul"], C("Cold Storage"), [("Cold Storage", "contact"), ("0.05", "amount")], ["transfer", "eth"], ["0.05"]),
    case("A06", "odd_contact_meant", "pay USDC Vault 100 usdc", ["USDC Vault"], C("USDC Vault"), [("Vault", "contact"), ("100", "amount")], ["pay", "usdc"], ["100"]),
    case("A07", "odd_contact_meant", "send 2 eth to ETH Wallet", ["ETH Wallet"], C("ETH Wallet"), [("ETH Wallet", "contact"), ("2", "amount")], ["send"], ["2"]),
    case("A08", "odd_contact_meant", "give Big Daddy Cool 0.3 eth for the concert", ["Big Daddy Cool"], C("Big Daddy Cool"), [("Big Daddy Cool", "contact"), ("the concert", "reason"), ("0.3", "amount")], ["eth"], ["0.3"]),
    case("A09", "odd_contact_meant", "send Mom 2 0.1 eth", ["Mom 2", "Mom"], C("Mom 2"), [("Mom 2", "contact"), ("0.1", "amount")], ["send", "eth"], ["0.1"]),
    case("A10", "odd_contact_meant", "pay Uber 12 usdc for last night's ride", ["Uber"], C("Uber"), [("Uber", "contact"), ("last night's ride", "reason"), ("12", "amount")], ["pay", "usdc"], ["12"]),
    case("A11", "odd_contact_meant", "send 50 usdc to Landlord", ["Landlord", "Rahul"], C("Landlord"), [("Landlord", "contact"), ("50", "amount")], ["send", "usdc"], ["50"]),
    case("A12", "odd_contact_meant", "send 0.4 eth to Bhaiya", ["Bhaiya"], C("Bhaiya"), [("Bhaiya", "contact"), ("0.4", "amount")], ["send", "eth"], ["0.4"]),
    case("A13", "odd_contact_meant", "pay Dad's Ledger 5 dai", ["Dad's Ledger"], C("Dad's Ledger"), [("Dad's Ledger", "contact"), ("5", "amount")], ["pay", "dai"], ["5"]),
    case("A14", "odd_contact_meant", "send 1 eth to 0.5 Club", ["0.5 Club"], C("0.5 Club"), [("0.5 Club", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("A15", "odd_contact_meant", "send 20 usdc to Pizza Fund", ["Pizza Fund"], C("Pizza Fund"), [("Pizza Fund", "contact"), ("20", "amount")], ["send", "usdc"], ["20"]),
    case("A16", "odd_contact_meant", "transfer 0.01 eth to Swap Guy", ["Swap Guy"], C("Swap Guy"), [("Swap Guy", "contact"), ("0.01", "amount")], ["transfer", "eth"], ["0.01"]),
    case("A17", "odd_contact_meant", "send 7 dai to Office", ["Office", "Work"], C("Office"), [("Office", "contact"), ("7", "amount")], ["send", "dai"], ["7"]),
    case("A18", "odd_contact_meant", "pay Aunty ji 300 rupees", ["Aunty ji"], C("Aunty ji"), [("Aunty ji", "contact"), ("300", "amount")], ["pay", "rupees"], ["300"]),
    # Saved names written as ordinary words, where the user means someone else.
    case("B01", "odd_contact_not_meant", "Pay rent 500 eth to priya", ["Rent 500", "Priya"], C("Priya"), [("rent", "reason"), ("500", "amount"), ("priya", "contact")], ["pay", "eth"], ["500"], ["Rent 500"]),
    case("B02", "odd_contact_not_meant", "I'm at the gym, send 1 eth to Rahul", ["Gym", "Rahul"], C("Rahul"), [("gym", "contact"), ("Rahul", "contact"), ("1", "amount")], ["send", "eth"], ["1"], ["Gym"]),
    case("B03", "odd_contact_not_meant", "send 2 usdc to Priya from my savings", ["Savings", "Priya"], C("Priya"), [("Priya", "contact"), ("savings", "contact"), ("2", "amount")], ["send", "usdc"], ["2"], ["Savings"]),
    case("B04", "odd_contact_not_meant", "send 1 eth to Rahul, it's for office supplies", ["Office", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("office supplies", "reason"), ("1", "amount")], ["send", "eth"], ["1"], ["Office"]),
    case("B05", "odd_contact_not_meant", "pay Rahul 20 usdc for the pizza fund", ["Pizza Fund", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("the pizza fund", "reason"), ("20", "amount")], ["pay", "usdc"], ["20"], ["Pizza Fund"]),
    case("B06", "odd_contact_not_meant", "send 0.1 eth to Priya for the uber", ["Uber", "Priya"], C("Priya"), [("Priya", "contact"), ("the uber", "reason"), ("0.1", "amount")], ["send", "eth"], ["0.1"], ["Uber"]),
    case("B07", "odd_contact_not_meant", "split the rent 500 usdc with Priya, send her half", ["Rent 500", "Priya"], C("Priya"), [("rent", "reason"), ("500", "amount"), ("Priya", "contact")], ["send", "usdc", "half"], ["500"], ["Rent 500"]),
    case("B08", "odd_contact_not_meant", "send Rahul 1 eth for landlord stuff", ["Landlord", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("landlord stuff", "reason"), ("1", "amount")], ["send", "eth"], ["1"], ["Landlord"]),
    case("B09", "odd_contact_not_meant", "send 2 eth to Priya for the cold storage drive", ["Cold Storage", "Priya"], C("Priya"), [("Priya", "contact"), ("the cold storage drive", "reason"), ("2", "amount")], ["send", "eth"], ["2"], ["Cold Storage"]),
    case("B10", "odd_contact_not_meant", "pay Rahul 3 dai, the work lunch", ["Work", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("the work lunch", "reason"), ("3", "amount")], ["pay", "dai"], ["3"], ["Work"]),
    case("B11", "odd_contact_not_meant", "send Priya 0.2 eth for her gym membership", ["Gym", "Priya"], C("Priya"), [("Priya", "contact"), ("her gym membership", "reason"), ("0.2", "amount")], ["send", "eth"], ["0.2"], ["Gym"]),
    case("B12", "odd_contact_not_meant", "send 1 eth to Rahul for mom's medicines", ["Mom", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("mom's medicines", "reason"), ("1", "amount")], ["send", "eth"], ["1"], ["Mom"]),
    case("B13", "odd_contact_not_meant", "send 5 usdc to Priya for savings bonds", ["Savings", "Priya"], C("Priya"), [("Priya", "contact"), ("savings bonds", "reason"), ("5", "amount")], ["send", "usdc"], ["5"], ["Savings"]),
    case("B14", "odd_contact_not_meant", "pay Rahul 2 eth for the big daddy cool concert", ["Big Daddy Cool", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("the big daddy cool concert", "reason"), ("2", "amount")], ["pay", "eth"], ["2"], ["Big Daddy Cool"]),
    # Real names saved exactly.
    case("C01", "real_contact_exact", "send 0.5 eth to Rahul Sharma", ["Rahul Sharma", "Rahul Verma"], C("Rahul Sharma"), [("Rahul Sharma", "contact"), ("0.5", "amount")], ["send", "eth"], ["0.5"]),
    case("C02", "real_contact_exact", "pay José 10 usdc for dinner", ["José"], C("José"), [("José", "contact"), ("dinner", "reason"), ("10", "amount")], ["pay", "usdc"], ["10"]),
    case("C03", "real_contact_exact", "send 0.1 eth to Zoë", ["Zoë", "Zoe Park"], C("Zoë"), [("Zoë", "contact"), ("0.1", "amount")], ["send", "eth"], ["0.1"]),
    case("C04", "real_contact_exact", "transfer 3 dai to Sean O'Brien", ["Sean O'Brien"], C("Sean O'Brien"), [("Sean O'Brien", "contact"), ("3", "amount")], ["transfer", "dai"], ["3"]),
    case("C05", "real_contact_exact", "send 1 eth to Nguyen Van An", ["Nguyen Van An"], C("Nguyen Van An"), [("Nguyen Van An", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("C06", "real_contact_exact", "pay Mohammed Al-Rashid 25 usdc", ["Mohammed Al-Rashid"], C("Mohammed Al-Rashid"), [("Mohammed Al-Rashid", "contact"), ("25", "amount")], ["pay", "usdc"], ["25"]),
    case("C07", "real_contact_exact", "send li 0.3 eth", ["Li", "Priya"], C("Li"), [("li", "contact"), ("0.3", "amount")], ["send", "eth"], ["0.3"]),
    case("C08", "real_contact_exact", "send 2 eth to priya sharma for the wedding gift", ["Priya Sharma"], C("Priya Sharma"), [("priya sharma", "contact"), ("the wedding gift", "reason"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("C09", "real_contact_exact", "can you pay Ananya Iyer 40 usdc? it's for the tuition", ["Ananya Iyer"], C("Ananya Iyer"), [("Ananya Iyer", "contact"), ("the tuition", "reason"), ("40", "amount")], ["pay", "usdc"], ["40"]),
    case("C10", "real_contact_exact", "send 0.2 eth to Sai", ["Sai", "Saira"], C("Sai"), [("Sai", "contact"), ("0.2", "amount")], ["send", "eth"], ["0.2"]),
    case("C11", "real_contact_exact", "pay Dr. Mehta 50 usdc for the consultation", ["Dr. Mehta"], C("Dr. Mehta"), [("Dr. Mehta", "contact"), ("the consultation", "reason"), ("50", "amount")], ["pay", "usdc"], ["50"]),
    case("C12", "real_contact_exact", "send 1.5 eth to Max", ["Max"], C("Max"), [("Max", "contact"), ("1.5", "amount")], ["send", "eth"], ["1.5"]),
    # Misspelt saved names: the fuzzy lookup must still find them.
    case("D01", "contact_typo", "pay 0.01eth to acount 6", ["My Account 6"], S("My Account 6"), [("acount 6", "person"), ("0.01", "amount")], ["pay", "eth"], ["0.01"]),
    case("D02", "contact_typo", "send 2 usdc to savngs", ["Savings"], S("Savings"), [("savngs", "person"), ("2", "amount")], ["send", "usdc"], ["2"]),
    case("D03", "contact_typo", "send 1 eth to rahl", ["Rahul"], S("Rahul"), [("rahl", "person"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("D04", "contact_typo", "pay priay 5 dai", ["Priya"], S("Priya"), [("priay", "person"), ("5", "amount")], ["pay", "dai"], ["5"]),
    case("D05", "contact_typo", "send 0.3 eth to rahul sharam", ["Rahul Sharma"], S("Rahul Sharma"), [("rahul sharam", "person"), ("0.3", "amount")], ["send", "eth"], ["0.3"]),
    case("D06", "contact_typo", "send 3 dai to jose", ["José"], S("José"), [("jose", "person"), ("3", "amount")], ["send", "dai"], ["3"]),
    case("D07", "contact_typo", "pay sean obrien 10 usdc", ["Sean O'Brien"], S("Sean O'Brien"), [("sean obrien", "person"), ("10", "amount")], ["pay", "usdc"], ["10"]),
    case("D08", "contact_typo", "send 2 eth to coldstorage", ["Cold Storage"], S("Cold Storage"), [("coldstorage", "person"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("D09", "contact_typo", "send 1 eth to mom2", ["Mom 2"], S("Mom 2"), [("mom2", "person"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("D10", "contact_typo", "pay ananya iyr 20 usdc", ["Ananya Iyer"], S("Ananya Iyer"), [("ananya iyr", "person"), ("20", "amount")], ["pay", "usdc"], ["20"]),
    case("D11", "contact_typo", "send 0.5 eth to big dady cool", ["Big Daddy Cool"], S("Big Daddy Cool"), [("big dady cool", "person"), ("0.5", "amount")], ["send", "eth"], ["0.5"]),
    case("D12", "contact_typo", "send 4 usdc to landlrd", ["Landlord"], S("Landlord"), [("landlrd", "person"), ("4", "amount")], ["send", "usdc"], ["4"]),
    case("D13", "contact_typo", "send 0.2 eth to my acount 6", ["My Account 6"], S("My Account 6"), [("acount 6", "person"), ("0.2", "amount")], ["send", "eth"], ["0.2"]),
    case("D14", "contact_typo", "transfer 1 dai to Pria Sharma", ["Priya Sharma"], S("Priya Sharma"), [("Pria Sharma", "person"), ("1", "amount")], ["transfer", "dai"], ["1"]),
    # People who are not in the address book.
    case("E01", "unknown_recipient", "send 0.2 eth to Kavya", ["Rahul", "Priya"], P("Kavya"), [("Kavya", "person"), ("0.2", "amount")], ["send", "eth"], ["0.2"]),
    case("E02", "unknown_recipient", "pay my plumber 30 usdc for fixing the sink", ["Rahul"], P("my plumber"), [("my plumber", "person"), ("fixing the sink", "reason"), ("30", "amount")], ["pay", "usdc"], ["30"]),
    case("E03", "unknown_recipient", "send 1 eth to Arjun Mehta", ["Arjun Kapoor"], P("Arjun Mehta"), [("Arjun Mehta", "person"), ("1", "amount")], ["send", "eth"], ["1"], ["Arjun Kapoor"]),
    case("E04", "unknown_recipient", "give Dr. Shah 50 usdc for the checkup", ["Priya"], P("Dr. Shah"), [("Dr. Shah", "person"), ("the checkup", "reason"), ("50", "amount")], ["usdc"], ["50"]),
    case("E05", "unknown_recipient", "send bhaiya 500 rupees", ["Rahul"], P("bhaiya"), [("bhaiya", "person"), ("500", "amount")], ["send", "rupees"], ["500"]),
    case("E06", "unknown_recipient", "pay Ms. Fernandes 12 dai for the tuition", ["Priya"], P("Ms. Fernandes"), [("Fernandes", "person"), ("the tuition", "reason"), ("12", "amount")], ["pay", "dai"], ["12"]),
    case("E07", "unknown_recipient", "send 0.05 eth to Tomás", ["Rahul"], P("Tomás"), [("Tomás", "person"), ("0.05", "amount")], ["send", "eth"], ["0.05"]),
    case("E08", "unknown_recipient", "send 2 eth to my cousin Neha for her birthday", ["Rahul"], P("my cousin Neha"), [("Neha", "person"), ("her birthday", "reason"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("E09", "unknown_recipient", "pay the electrician 40 usdc", ["Priya"], P("the electrician"), [("electrician", "person"), ("40", "amount")], ["pay", "usdc"], ["40"]),
    case("E10", "unknown_recipient", "send Rohan 0.1 eth for the movie tickets", ["Rahul"], P("Rohan"), [("Rohan", "person"), ("the movie tickets", "reason"), ("0.1", "amount")], ["send", "eth"], ["0.1"], ["Rahul"]),
    case("E11", "unknown_recipient", "send 1 eth to Wei Zhang", ["Priya"], P("Wei Zhang"), [("Wei Zhang", "person"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("E12", "unknown_recipient", "pay Grandma Rose 20 usdc", ["Rahul"], P("Grandma Rose"), [("Grandma Rose", "person"), ("20", "amount")], ["pay", "usdc"], ["20"]),
    # Names in the sentence that are not the payee.
    case("F01", "names_in_sentence", "Ravi said to send 2 eth to Priya", ["Priya"], C("Priya"), [("Ravi", "person"), ("Priya", "contact"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("F02", "names_in_sentence", "split dinner with Arjun and Kavya, send my half to Rahul", ["Rahul"], C("Rahul"), [("Arjun", "person"), ("Kavya", "person"), ("dinner", "reason"), ("Rahul", "contact")], ["send", "half"], []),
    case("F03", "names_in_sentence", "tell Meera I paid; now send 1 eth to Rahul", ["Rahul"], C("Rahul"), [("Meera", "person"), ("Rahul", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("F04", "names_in_sentence", "my sister Anjali wants me to pay Priya 0.3 eth", ["Priya"], C("Priya"), [("Anjali", "person"), ("Priya", "contact"), ("0.3", "amount")], ["pay", "eth"], ["0.3"]),
    case("F05", "names_in_sentence", "send 5 usdc to Rahul, it was Karan's idea", ["Rahul"], C("Rahul"), [("Karan", "person"), ("Rahul", "contact"), ("5", "amount")], ["send", "usdc"], ["5"]),
    case("F06", "names_in_sentence", "pay Priya 1 eth for the trip with Sam and Leo", ["Priya"], C("Priya"), [("Sam", "person"), ("Leo", "person"), ("Priya", "contact"), ("1", "amount")], ["pay", "eth"], ["1"]),
    case("F07", "names_in_sentence", "Priya's brother Dev needs 2 eth, send it to Priya", ["Priya"], C("Priya"), [("Dev", "person"), ("Priya", "contact"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("F08", "names_in_sentence", "did my payment to Rahul for Nisha's gift go through?", ["Rahul"], C("Rahul"), [("Nisha", "person"), ("Rahul", "contact")], ["payment"], []),
    case("F09", "names_in_sentence", "send 1 eth to Priya and tell her Mohan says hi", ["Priya"], C("Priya"), [("Mohan", "person"), ("Priya", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("F10", "names_in_sentence", "Aditi and I owe Rahul 0.4 eth for groceries", ["Rahul"], C("Rahul"), [("Aditi", "person"), ("Rahul", "contact"), ("groceries", "reason"), ("0.4", "amount")], ["eth"], ["0.4"]),
    case("F11", "names_in_sentence", "send 3 dai to Kabir, Priya already paid", ["Priya"], P("Kabir"), [("Kabir", "person"), ("Priya", "contact"), ("3", "amount")], ["send", "dai"], ["3"]),
    case("F12", "names_in_sentence", "pay Rahul back for the cab Ishaan booked", ["Rahul"], C("Rahul"), [("Ishaan", "person"), ("Rahul", "contact")], ["pay"], []),
    case("F13", "names_in_sentence", "send Professor Rao 10 usdc, my friend Tanvi recommended him", ["Priya"], P("Professor Rao"), [("Professor Rao", "person"), ("Tanvi", "person"), ("10", "amount")], ["send", "usdc"], ["10"]),
    case("F14", "names_in_sentence", "Mom says send 1 eth to Rahul", ["Mom", "Rahul"], C("Rahul"), [("Mom", "contact"), ("Rahul", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    # Wallet requests with no names, next to contacts whose names hold wallet words.
    case("G01", "no_names", "swap 10 usdc to eth", ["Swap Guy", "Rahul"], None, [("10", "amount")], ["swap", "usdc", "eth"], ["10"]),
    case("G02", "no_names", "what's my eth balance", ["ETH Wallet"], None, [], ["eth", "balance"], []),
    case("G03", "no_names", "revoke the usdc allowance", ["Rahul"], None, [], ["revoke", "usdc", "allowance"], []),
    case("G04", "no_names", "send 0.1 eth to 0x90F79bf6EB2c4f870365E785982E1f101E93b906", ["Priya"], None, [("0x90F79bf6EB2c4f870365E785982E1f101E93b906", "address"), ("0.1", "amount")], ["send", "eth"], ["0.1"]),
    case("G05", "no_names", "how much gas does a transfer cost right now", ["Gas Money"], None, [], ["gas", "transfer"], []),
    case("G06", "no_names", "show my last 5 transactions", ["Rahul"], None, [], ["transactions"], []),
    case("G07", "no_names", "send 2 eth to vitalik.eth", ["Priya"], None, [("vitalik.eth", "person"), ("2", "amount")], ["send"], ["2"]),
    case("G08", "no_names", "swap half my usdc for dai", ["Priya"], None, [], ["swap", "half", "usdc", "dai"], []),
    case("G09", "no_names", "bridge 1 eth to arbitrum", ["Bridge Club"], None, [("1", "amount")], ["bridge", "eth", "arbitrum"], ["1"]),
    case("G10", "no_names", "approve uniswap to spend 100 usdc", ["Rahul"], None, [("100", "amount")], ["approve", "uniswap", "spend", "usdc"], ["100"]),
    # Numbers next to and inside names.
    case("H01", "number_names", "send mom 5 eth", ["Priya"], P("mom"), [("mom", "person"), ("5", "amount")], ["send", "eth"], ["5"]),
    case("H02", "number_names", "pay Rahul 2", ["Rahul"], C("Rahul"), [("Rahul", "contact"), ("2", "amount")], ["pay"], ["2"]),
    case("H03", "number_names", "send 2 usdc to Team 7", ["Team 7"], C("Team 7"), [("Team 7", "contact"), ("2", "amount")], ["send", "usdc"], ["2"]),
    case("H04", "number_names", "send 2 usdc to team 8", ["Team 7"], P("team 8"), [("team 8", "person"), ("2", "amount")], ["send", "usdc"], ["2"], ["Team 7"]),
    case("H05", "number_names", "pay Agent 47 1 eth", ["Agent 47"], C("Agent 47"), [("Agent 47", "contact"), ("1", "amount")], ["pay", "eth"], ["1"]),
    case("H06", "number_names", "send account 6 0.2 eth", ["My Account 6"], S("My Account 6"), [("account 6", "person"), ("0.2", "amount")], ["send", "eth"], ["0.2"]),
    case("H07", "number_names", "send 3 dai to Flat 4B", ["Flat 4B"], C("Flat 4B"), [("Flat 4B", "contact"), ("3", "amount")], ["send", "dai"], ["3"]),
    case("H08", "number_names", "send 1 eth to Rahul 2", ["Rahul", "Rahul 2"], C("Rahul 2"), [("Rahul 2", "contact"), ("1", "amount")], ["send", "eth"], ["1"], ["Rahul"]),
]

#: A second batch, written after the first was scored: duplicate and near-duplicate saved names, and Hinglish.
EXTRA = [
    # Saved names that repeat, differ only in case or punctuation, or extend one another.
    case("X01", "duplicate_contacts", "send 1 eth to Rahul", ["Rahul", "Rahul"], C("Rahul"), [("Rahul", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("X02", "duplicate_contacts", "send 1 eth to rahul", ["Rahul", "RAHUL"], C("Rahul"), [("rahul", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("X03", "duplicate_contacts", "pay Rahul 2 usdc", ["Rahul", "Rahul."], C("Rahul"), [("Rahul", "contact"), ("2", "amount")], ["pay", "usdc"], ["2"]),
    case("X04", "duplicate_contacts", "send 0.5 eth to rahul 2", ["Rahul", "Rahul 2"], C("Rahul 2"), [("rahul 2", "contact"), ("0.5", "amount")], ["send", "eth"], ["0.5"], ["Rahul"]),
    case("X05", "duplicate_contacts", "send 2 eth to Rahul Sharma", ["Rahul", "Rahul Sharma", "Rahul Verma"], C("Rahul Sharma"), [("Rahul Sharma", "contact"), ("2", "amount")], ["send", "eth"], ["2"], ["Rahul"]),
    case("X06", "duplicate_contacts", "send 2 eth to Rahul", ["Rahul Sharma", "Rahul Verma"], S("Rahul Sharma"), [("Rahul", "person"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("X07", "duplicate_contacts", "send 2 eth to rahul s", ["Rahul Sharma", "Rahul S"], C("Rahul S"), [("rahul s", "contact"), ("2", "amount")], ["send", "eth"], ["2"]),
    case("X08", "duplicate_contacts", "pay Priya 10 dai", ["Priya", "Priya", "Priya Sharma"], C("Priya"), [("Priya", "contact"), ("10", "amount")], ["pay", "dai"], ["10"]),
    case("X09", "duplicate_contacts", "pay priya sharma 10 dai", ["Priya", "Priya Sharma"], C("Priya Sharma"), [("priya sharma", "contact"), ("10", "amount")], ["pay", "dai"], ["10"], ["Priya"]),
    case("X10", "duplicate_contacts", "send 1 eth to Mom", ["Mom", "Mom 2", "Mom (old)"], C("Mom"), [("Mom", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("X11", "duplicate_contacts", "send 1 eth to mom 2", ["Mom", "Mom 2"], C("Mom 2"), [("mom 2", "contact"), ("1", "amount")], ["send", "eth"], ["1"], ["Mom"]),
    case("X12", "duplicate_contacts", "send 1 eth to mom 3", ["Mom", "Mom 2"], P("mom 3"), [("mom 3", "person"), ("1", "amount")], ["send", "eth"], ["1"], ["Mom", "Mom 2"]),
    case("X13", "duplicate_contacts", "send 5 usdc to Rahul and Rahul 2", ["Rahul", "Rahul 2"], C("Rahul 2"), [("Rahul 2", "contact"), ("5", "amount")], ["send", "usdc"], ["5"]),
    case("X14", "duplicate_contacts", "send 1 eth to José", ["José", "Jose"], C("José"), [("José", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("X15", "duplicate_contacts", "send 1 eth to jose", ["José", "Jose"], C("Jose"), [("jose", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    case("X16", "duplicate_contacts", "send 0.1 eth to Dad", ["Dad", "dad", "DAD"], C("Dad"), [("Dad", "contact"), ("0.1", "amount")], ["send", "eth"], ["0.1"]),
    case("X17", "duplicate_contacts", "send 0.1 eth to Daddy", ["Dad", "Daddy"], C("Daddy"), [("Daddy", "contact"), ("0.1", "amount")], ["send", "eth"], ["0.1"], ["Dad"]),
    case("X18", "duplicate_contacts", "send 0.1 eth to dady", ["Dad", "Daddy"], S("Daddy"), [("dady", "person"), ("0.1", "amount")], ["send", "eth"], ["0.1"]),
    case("X19", "duplicate_contacts", "transfer 3 dai to Work", ["Work", "Work 2", "Work Wallet"], C("Work"), [("Work", "contact"), ("3", "amount")], ["transfer", "dai"], ["3"]),
    case("X20", "duplicate_contacts", "transfer 3 dai to work wallet", ["Work", "Work Wallet"], C("Work Wallet"), [("work", "contact"), ("3", "amount")], ["transfer", "dai"], ["3"], ["Work"]),
    case("X21", "duplicate_contacts", "send 1 eth to Rahul for Rahul 2's birthday", ["Rahul", "Rahul 2"], C("Rahul"), [("Rahul", "contact"), ("1", "amount")], ["send", "eth"], ["1"]),
    # Numbered saved names: the number is part of the name ("Rahul 2" is not "Rahul", "Mom 3" is not "Mom").
    case("N01", "numbered_contacts", "send 1 eth to Rahul 3", R3 := ["Rahul", "Rahul 2", "Rahul 3"], C("Rahul 3"), [("Rahul 3", "contact"), ("1", "amount")], ["send", "eth"], ["1"], ["Rahul", "Rahul 2"]),
    case("N02", "numbered_contacts", "send 1 eth to rahul 4", R3, P("rahul 4"), [("rahul 4", "person"), ("1", "amount")], ["send", "eth"], ["1"], ["Rahul", "Rahul 2", "Rahul 3"]),
    case("N03", "numbered_contacts", "pay Rahul 2 2 eth", R3, C("Rahul 2"), [("Rahul 2", "contact")], ["pay", "eth"], ["2"], ["Rahul"]),
    case("N04", "numbered_contacts", "send 2 eth to Rahul 2", R3, C("Rahul 2"), [("Rahul 2", "contact"), ("2", "amount")], ["send", "eth"], ["2"], ["Rahul"]),
    case("N05", "numbered_contacts", "send Rahul 2 eth", R3, C("Rahul"), [("Rahul", "contact"), ("2", "amount")], ["send", "eth"], ["2"], ["Rahul 2"]),
    case("N06", "numbered_contacts", "rahul 3 ko 0.5 eth bhej do", R3, C("Rahul 3"), [("rahul 3", "contact"), ("0.5", "amount")], ["eth"], ["0.5"], ["Rahul"]),
    case("N07", "numbered_contacts", "send 0.1 eth to rahul2", R3, S("Rahul 2"), [("rahul2", "person"), ("0.1", "amount")], ["send", "eth"], ["0.1"], ["Rahul"]),
    case("N08", "numbered_contacts", "send 0.1 eth to Rahul #2", R3, S("Rahul 2"), [("Rahul #2", "person"), ("0.1", "amount")], ["send", "eth"], ["0.1"], ["Rahul"]),
    case("N09", "numbered_contacts", "send 1 eth to Rahul and 2 eth to Rahul 3", R3, C("Rahul 3"), [("Rahul 3", "contact"), ("1", "amount"), ("2", "amount")], ["send", "eth"], ["1", "2"]),
    case("N10", "numbered_contacts", "send 1 eth to mom 3", M2 := ["Mom", "Mom 2"], P("mom 3"), [("mom 3", "person"), ("1", "amount")], ["send", "eth"], ["1"], ["Mom", "Mom 2"]),
    case("N11", "numbered_contacts", "mom 2 ko 1 eth bhejo", M2, C("Mom 2"), [("mom 2", "contact"), ("1", "amount")], ["eth"], ["1"], ["Mom"]),
    case("N12", "numbered_contacts", "send 3 usdc to Priya 2", P2 := ["Priya 1", "Priya 2"], C("Priya 2"), [("Priya 2", "contact"), ("3", "amount")], ["send", "usdc"], ["3"], ["Priya 1"]),
    case("N13", "numbered_contacts", "send 3 usdc to Priya", P2, S("Priya 1"), [("Priya", "person"), ("3", "amount")], ["send", "usdc"], ["3"]),
    case("N14", "numbered_contacts", "send 3 usdc to priya 3", P2, P("priya 3"), [("priya 3", "person"), ("3", "amount")], ["send", "usdc"], ["3"], ["Priya 1", "Priya 2"]),
    case("N15", "numbered_contacts", "move 5 dai to Account 10", A3 := ["Account 1", "Account 2", "Account 10"], C("Account 10"), [("Account 10", "contact"), ("5", "amount")], ["dai"], ["5"], ["Account 1"]),
    case("N16", "numbered_contacts", "move 5 dai to Account 1", A3, C("Account 1"), [("Account 1", "contact"), ("5", "amount")], ["dai"], ["5"], ["Account 10"]),
    case("N17", "numbered_contacts", "move 5 dai to acount 2", A3, S("Account 2"), [("acount 2", "person"), ("5", "amount")], ["dai"], ["5"]),
    case("N18", "numbered_contacts", "move 10 dai to Account 2 and 5 dai to Account 1", A3, C("Account 2"), [("Account 2", "contact"), ("Account 1", "contact"), ("10", "amount"), ("5", "amount")], ["dai"], ["10", "5"]),
    case("N19", "numbered_contacts", "pay Rahul 3 30 usdc for the trip", R3, C("Rahul 3"), [("Rahul 3", "contact"), ("the trip", "reason"), ("30", "amount")], ["pay", "usdc"], ["30"], ["Rahul"]),
    case("N20", "numbered_contacts", "send 0.3 eth to Rahul 3 and tell Rahul 2 thanks", R3, C("Rahul 3"), [("Rahul 3", "contact"), ("Rahul 2", "contact"), ("0.3", "amount")], ["send", "eth"], ["0.3"], ["Rahul"]),
    case("N21", "numbered_contacts", "send 1 eth to Mom 2 for mom's birthday", M2, C("Mom 2"), [("Mom 2", "contact"), ("mom's birthday", "reason"), ("1", "amount")], ["send", "eth"], ["1"]),
    # Hinglish.
    case("Y01", "hinglish", "bhai ko 500 rupees bhej do for chai", ["Bhai", "Rahul"], C("Bhai"), [("bhai", "contact"), ("chai", "reason"), ("500", "amount")], ["rupees"], ["500"]),
    case("Y02", "hinglish", "Rahul ko 0.2 eth bhejna hai, kal ka dinner tha", ["Rahul"], C("Rahul"), [("Rahul", "contact"), ("dinner", "reason"), ("0.2", "amount")], ["eth"], ["0.2"]),
    case("Y03", "hinglish", "mummy ko 2 usdc transfer kar do dawai ke liye", ["Mummy"], C("Mummy"), [("mummy", "contact"), ("dawai", "reason"), ("2", "amount")], ["usdc", "transfer"], ["2"]),
    case("Y04", "hinglish", "priya ko 1 eth de do, rent ka hissa", ["Priya", "Rent 500"], C("Priya"), [("priya", "contact"), ("rent ka hissa", "reason"), ("1", "amount")], ["eth"], ["1"]),
    case("Y05", "hinglish", "yaar Arjun ko 50 dai bhej, movie tickets ke paise", ["Rahul"], P("Arjun"), [("Arjun", "person"), ("movie tickets", "reason"), ("50", "amount")], ["dai"], ["50"]),
    case("Y06", "hinglish", "chotu ko 0.05 eth bhejo", ["Chotu"], C("Chotu"), [("chotu", "contact"), ("0.05", "amount")], ["eth"], ["0.05"]),
    case("Y07", "hinglish", "bhaiya ko 300 rupees bhej do, auto ka kiraya", ["Bhaiya", "Rahul"], C("Bhaiya"), [("bhaiya", "contact"), ("auto ka kiraya", "reason"), ("300", "amount")], ["rupees"], ["300"]),
    case("Y08", "hinglish", "didi ko 1.5 eth bhejna, shaadi ka gift", ["Didi"], C("Didi"), [("didi", "contact"), ("shaadi ka gift", "reason"), ("1.5", "amount")], ["eth"], ["1.5"]),
    case("Y09", "hinglish", "rahl ko 2 usdc bhej de", ["Rahul"], S("Rahul"), [("rahl", "person"), ("2", "amount")], ["usdc"], ["2"]),
    case("Y10", "hinglish", "neha ko 20 dai bhejo aur Rahul ko 10", ["Rahul"], P("neha"), [("neha", "person"), ("Rahul", "contact"), ("20", "amount"), ("10", "amount")], ["dai"], ["20", "10"]),
    case("Y11", "hinglish", "swap kar do 10 usdc to eth", ["Rahul"], None, [("10", "amount")], ["swap", "usdc", "eth"], ["10"]),
]


def write(cases: list[dict], name: str) -> None:
    ids = [c["id"] for c in cases]
    assert len(ids) == len(set(ids)), "duplicate case id"
    for c in cases:
        for p in c["planted"]:
            assert p["text"].lower() in c["text"].lower(), (c["id"], p["text"])
    out = Path(__file__).with_name(name)
    out.write_text("".join(json.dumps(c, ensure_ascii=False) + "\n" for c in cases), encoding="utf-8")
    print(f"{len(cases)} cases -> {out.name}")


if __name__ == "__main__":
    write(CASES, "contact_cases.jsonl")
    write(EXTRA, "contact_cases_extra.jsonl")
