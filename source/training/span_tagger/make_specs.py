"""Builds message specs for prompt.md: what each generated message must contain.

Run: python training/span_tagger/make_specs.py [count] [seed] [mix] > specs.json
  mix b1 (default): the first batch, unchanged so its seeds still give the same specs.
  mix b2: everyday wallet chat. Each spec gets a realistic situation (`scenario`) and the mix adds
  follow-ups that refer back with a pronoun, corrections, scheduled and batch payments, history questions,
  contact management, money requests, short reasons ("rent", "chai") and public chain, protocol and
  exchange names that must stay untagged.
  mix b3: mostly innocent messages full of product, wallet, network and token names, everyday words that
  are not people ("someone", "another") and short confirmations, plus payments with number-word amounts and
  uppercase assets ("ten DAI"), relation-plus-name people ("my cook Lalita"), clause reasons ("as a
  thank-you") and narrative context.

Names, titled names, saved contacts and reason phrases that any eval case in the privacy eval plants (or
lists as a contact) are left out, so generated training messages do not copy held-out values. Relations,
honorific suffixes, amounts and one-word reasons ("rent", "salary") are a small shared vocabulary and
are kept.
"""

import json
import random
import re
import sys
from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parents[3] / "tests" / "information_extraction" / "privacy"

NAMES = ["Gopal", "Ines", "Bilal", "Tanya", "Zubin", "Ayaan", "Esha", "Rehan", "Siddhi", "Naveen", "Ruchi", "Ilya",
         "Noor", "Mateo", "Yuki", "Kofi", "Sofia", "Rafael", "Freya", "Darius", "Hiro", "Lucas", "Amara", "Elif",
         "Bianca", "Leah", "Aarav", "Joel"]
SUFFIXES = ["bhaiya", "didi", "bhai", "uncle", "aunty", "sir", "ji"]
RELATIONS = ["my mom", "mom", "papa", "my brother", "my sister-in-law", "my flatmate", "my manager", "my maid",
             "the carpenter", "my driver", "my nani", "my aunt", "my colleague", "the society secretary"]
TITLED = ["Dr. Bhatt", "Mr. Shah", "Ms. Pillai", "Mrs. Das", "Prof. Menon", "Dr. Khan"]
ODD_CONTACTS = ["Bike EMI", "Rainy Day", "Dhobi", "Locker 12", "Cold Wallet", "Acct 6", "Kirana", "Milk Guy",
                "Trip Fund", "Home"]
AMOUNTS = ["0.05", "0.4", "1", "2.5", "15", "25", "120", "500", "1,200", "1,50,000", "2k", "1.5K", "fifty",
           "five hundred", "do sau", "0.0075", "3"]
VALUES = {"120": 120, "500": 500, "1,200": 1200, "1,50,000": 150000, "2k": 2000, "1.5K": 1500,
          "five hundred": 500, "do sau": 200}
ASSETS = ["eth", "ETH", "usdc", "USDT", "dai", "matic", "rupees", "dollars", "₹", "$"]
REASONS = ["the electrician", "her coaching fees", "our goa villa", "the broadband bill", "last week's movie",
           "the gas cylinder", "my half of the cab", "his birthday dinner", "the laptop repair", "march maintenance",
           "the wedding shagun", "the camping gear"]
DISTRACTORS = {
    "pay": ["by 6pm", "tomorrow", "on the 5th", "on mainnet", "from my main wallet", "asap"],
    "split": ["between 3 of us", "last saturday"],
    "status": ["yesterday", "2 hours ago", "this morning"],
    "mention": ["today", "on arbitrum", "staking", "an approval", "my seed phrase backup", "the bridge",
                "this airdrop", "a new token", "my portfolio"],
    "wallet": ["last 5 transactions", "gas fees", "unlimited approval", "my balance", "swap", "slippage", "10 gwei"],
}
KINDS = ["pay"] * 9 + ["split"] * 2 + ["status"] * 2 + ["mention"] * 2 + ["wallet"] * 3
#: Share of specs with a contact detail (e-mail, UPI ID, phone, link, username), so the new model keeps
#: the base model's skill at finding them.
EXTRAS_SHARE = 0.15
EXTRA_TYPES = ["email", "upi", "phone", "url", "username"]
MAIL_DOMAINS = ["gmail.com", "yahoo.co.in", "outlook.com", "proton.me", "fastmail.com", "rediffmail.com"]
UPI_HANDLES = ["okaxis", "okicici", "okhdfcbank", "oksbi", "ybl", "paytm", "ibl", "upi"]
SURNAMES = ["rao", "menon", "shah", "k", "v", "das", "pillai", "nair", "jain", "iyer"]


#: Eval files whose values each mix keeps out, fixed per mix so a new eval file does not change old seeds.
EVAL_FILES = {
    "b1": ["cases.jsonl", "contact_cases.jsonl", "contact_cases_extra.jsonl", "typo_cases.jsonl",
           "held/dev_cases.jsonl", "held/llm_evals_cases.jsonl", "held/test_cases.jsonl"],
}
EVAL_FILES["b2"] = EVAL_FILES["b1"]
EVAL_FILES["b3"] = EVAL_FILES["b1"] + ["chat_cases.jsonl"]
# b3 was generated before the held-out chat set was excluded (review on #209); every later mix keeps it out.
EVAL_FILES["b4"] = EVAL_FILES["b3"] + ["held/chat_test_cases.jsonl"]
LATEST = "b4"


def eval_values(files: list[str]) -> set[str]:
    """Every planted span and contact in these eval files, lowercased (also inside multi-turn chats)."""
    seen: set[str] = set()
    for name in files:
        for line in (EVAL_DIR / name).read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            case = json.loads(line)
            for part in [case, *case.get("turns", [])]:
                seen |= {p["text"].lower() for p in part.get("planted") or [] if isinstance(p, dict) and "text" in p}
            seen |= {str(c).lower() for c in case.get("contacts") or []}
    return seen


def without_eval(pool: list[str], used: set[str]) -> list[str]:
    return [v for v in pool if v.lower() not in used]


def person(rng: random.Random, pools: dict, odd_ok: bool) -> str:
    pick = rng.random()
    if odd_ok and pick < 0.2:
        return rng.choice(pools["odd"])
    if pick < 0.45:
        return rng.choice(RELATIONS)
    if pick < 0.55:
        return rng.choice(pools["titled"])
    name = rng.choice(pools["names"])
    if rng.random() < 0.2:
        name = f"{name} {rng.choice(SUFFIXES)}"
    return name.lower() if rng.random() < 0.3 else name


def extra(rng: random.Random, pools: dict, persons: list[dict]) -> dict:
    """A made-up contact detail, built from a spec person's first name when there is one."""
    named = [p["text"].split()[0] for p in persons if p["text"].split()[0].capitalize() in pools["names"]]
    first = (named[0] if named and rng.random() < 0.7 else rng.choice(pools["names"])).lower()
    sep, sur, num = rng.choice([".", "_", ""]), rng.choice(SURNAMES), str(rng.randint(1, 99))
    kind = rng.choice(EXTRA_TYPES)
    if kind == "email":
        text = f"{first}{rng.choice([sep + sur, num, ''])}@{rng.choice(MAIL_DOMAINS)}"
    elif kind == "upi":
        text = f"{first}{rng.choice([sep + sur, num, ''])}@{rng.choice(UPI_HANDLES)}"
    elif kind == "phone":
        digits = str(rng.choice([6, 7, 8, 9])) + "".join(str(rng.randint(0, 9)) for _ in range(9))
        text = rng.choice([digits, f"{digits[:5]} {digits[5:]}", f"+91 {digits[:5]} {digits[5:]}", f"+91-{digits}"])
    elif kind == "url":
        text = rng.choice([f"paypal.me/{first}{sur}", f"linktr.ee/{first}_{sur}", f"https://rzp.io/l/{first}{num}",
                           f"instagram.com/{first}.{sur}"])
    else:
        text = f"@{first}{rng.choice(['_' + sur, num, '_eth', '.dev'])}"
    return {"text": text, "type": kind}


TIME_WORDS = {"by 6pm", "tomorrow", "on the 5th", "asap", "yesterday", "2 hours ago", "this morning",
              "last saturday", "today"}


def one_time_word(picked: list[str]) -> list[str]:
    """Keeps only the first time word ("tomorrow" and "on the 5th" together read as a contradiction).
    Draws no random numbers, so earlier seeds give the same specs apart from the dropped word."""
    out, timed = [], False
    for d in picked:
        if d in TIME_WORDS:
            if timed:
                continue
            timed = True
        out.append(d)
    return out


def spec(rng: random.Random, pools: dict, seed: int, i: int) -> dict:
    kind = rng.choice(KINDS)
    persons, amounts, reason = [], [], None
    if kind in ("pay", "split", "status"):
        persons.append({"text": person(rng, pools, odd_ok=kind != "split"), "role": "recipient"})
        amounts.append(rng.choice(AMOUNTS))
        if kind == "status":
            reason = rng.choice([None, "invent"])
        else:
            reason = rng.choice([None, "invent", rng.choice(pools["reasons"])])
        if kind == "split" and rng.random() < 0.6:
            persons.append({"text": person(rng, pools, odd_ok=False), "role": "mentioned"})
    elif kind == "mention":
        persons.append({"text": person(rng, pools, odd_ok=False), "role": "mentioned"})
        if rng.random() < 0.5:
            amounts.append(rng.choice(AMOUNTS))
    extras = [extra(rng, pools, persons)] if kind != "status" and rng.random() < EXTRAS_SHARE else []
    k = 1 if kind == "wallet" else rng.choice([0, 1, 1, 2])
    asset = rng.choice(ASSETS)
    if asset.lower() == "eth" and any(VALUES.get(a, 0) >= 100 for a in amounts):
        asset = rng.choice(["usdc", "USDT", "dai", "rupees", "₹"])  # "2k eth" is not an everyday payment
    if asset in ("$", "₹") and any(not a[0].isdigit() or a.startswith("0.0") for a in amounts):
        asset = "dollars" if asset == "$" else "rupees"  # nobody writes "$five hundred" or "₹0.0075"
    return {
        "id": f"s{seed}-{i:05d}", "kind": kind, "persons": persons, "amounts": amounts, "asset": asset,
        "reason": reason, "extras": extras, "distractors": one_time_word(rng.sample(DISTRACTORS[kind], k=k)),
        "language": rng.choice(["english"] * 5 + ["hinglish"] * 3 + ["english_indian"] * 2),
        "style": rng.choice(["terse", "terse", "casual", "casual", "polite", "rambling"]),
        "typos": rng.choice(["none", "none", "light", "heavy"]),
    }


# ---- mix b2: everyday wallet chat -------------------------------------------------------------------------

MORE_NAMES = ["Harsh", "Mansi", "Kriti", "Varun", "Swati", "Abhay", "Jaya", "Kunal", "Shruti", "Pallavi", "Nitin",
              "Divya", "Sameer", "Rashmi", "Tushar", "Bhavna", "Chirag", "Deepa", "Gaurav", "Hema", "Irfan", "Jatin",
              "Komal", "Lokesh", "Madhu", "Nikita", "Om", "Pranav", "Reema", "Sahil", "Tara", "Uday", "Vidya",
              "Yogesh", "Zara", "Ankur", "Bhumi", "Charu", "Yuvraj", "Ekta", "Faiz", "Girish", "Heer", "Ishita",
              "Jai", "Kabeer", "Lavanya", "Manav", "Naina", "Ojas", "Parth", "Rhea", "Shaurya", "Trisha", "Vihaan",
              "Anika", "Kiaan", "Myra", "Reyansh", "Sia", "Emma", "Liam", "Omar", "Chloe", "Diego", "Hana",
              "Ivan", "Jin", "Kai", "Luca", "Maya", "Nadia", "Oscar", "Priyanshu", "Quinn", "Ravi", "Selin"]
MORE_RELATIONS = ["my wife", "my husband", "my son", "my daughter", "dad", "my mother-in-law", "my landlord",
                  "my roommate", "my cook", "the watchman", "my tutor", "my coach", "my boss", "my sister",
                  "my cousin", "my uncle", "chachu", "mami", "my neighbour", "the plumber", "the dhobi",
                  "the presswala", "my best friend", "my gf", "my bf", "the milkman", "the electrician"]
SHORT_REASONS = ["rent", "salary", "chai", "uber", "auto", "petrol", "groceries", "emi", "tuition", "recharge",
                 "dinner", "lunch", "movie", "gift", "fees", "deposit", "maintenance", "overtime", "tip", "snacks",
                 "medicines", "parking", "laundry", "bills", "wifi", "biryani", "momos", "drinks", "tickets", "cab"]
MORE_REASONS = ["the airport drop", "this month's rent", "her school fees", "the trip to manali", "his salary",
                "the pizza last night", "the concert passes", "your share of the airbnb", "the new tyres",
                "the AC service", "dad's checkup", "the cake for mom's birthday", "the football turf", "the netflix plan",
                "the shaadi gift", "the bike servicing", "the hostel mess bill", "the electricity bill this month"]
B2_AMOUNTS = AMOUNTS + ["0.001", "0.0001", "0.002", "0.25", "10", "5k", "2,500", "1 lakh", "2.5 lakh", "0.015",
                        "hundred", "two", "ten", "300", "75", "0.5"]
B2_VALUES = {**VALUES, "5k": 5000, "2,500": 2500, "1 lakh": 100000, "2.5 lakh": 250000, "hundred": 100, "300": 300,
             "fifty": 50, "two": 2, "ten": 10}
PAYMENT_PUBLIC_NAMES = ["on Polygon", "on Arbitrum", "on Base", "on Ethereum", "on Optimism", "on Solana", "on Tron",
                        "on Sepolia", "from Binance", "from my MetaMask"]
PUBLIC_NAMES = ["on Polygon", "on Arbitrum", "on Base", "on Ethereum", "on Optimism", "via Uniswap", "on Solana",
                "from Binance", "on WazirX", "on CoinDCX", "in MetaMask", "on Sepolia", "on Aave", "with Lido",
                "on OpenSea", "on Etherscan", "the APR", "the APY", "on Tron", "1inch"]
B2_DISTRACTORS = {
    "pay": ["tomorrow", "asap", "by 6pm", "on mainnet", "from my main wallet", "right now", "before 10"],
    "followup": ["him", "her", "them", "usko", "unko", "isko", "same", "again", "too", "also"],
    "correction": ["instead", "not", "cancel", "wrong", "by mistake", "don't", "galti se"],
    "schedule": ["every month", "every friday", "on the 1st", "weekly", "starting next week", "every sunday"],
    "history": ["last month", "last week", "this year", "in total", "so far", "since january"],
    "contacts": ["address", "contacts", "saved", "rename", "remove"],
    "request": ["owes me", "pay me back", "remind", "request"],
    "batch": ["each", "both", "all three"],
    "split": ["between 3 of us", "equally", "half"],
    "wallet": ["gas", "slippage", "my balance", "approvals", "staking", "bridge", "swap", "seed phrase", "smart account"],
    "mention": ["this token", "an airdrop", "that app", "staking"],
}
B2_KINDS = (["pay"] * 22 + ["followup"] * 14 + ["correction"] * 8 + ["schedule"] * 7 + ["history"] * 9 +
            ["contacts"] * 6 + ["request"] * 5 + ["batch"] * 5 + ["split"] * 4 + ["wallet"] * 15 + ["mention"] * 5)
SCENARIOS = {
    "pay": ["paying back a friend who covered a shared cost", "a monthly payment to someone who works for the user",
            "sending money to family", "paying a local shop or service person", "a gift", "a deposit or an advance",
            "a quick small payment typed in a hurry", "paying for something bought from a friend",
            "a payment the user was reminded about by someone", "topping up a family member who asked for money"],
    "followup": ["a second message right after an earlier payment, referring to the same person with a pronoun",
                 "repeating the last payment to the same person", "adding one more recipient to the earlier request",
                 "changing only the amount of the payment just requested", "asking to send the same to a new person",
                 "a very short follow-up of three to six words"],
    "correction": ["the user chose the wrong person and corrects it", "cancelling a payment that is still pending",
                   "fixing the amount of a payment just requested", "stopping a payment and sending to someone else instead"],
    "schedule": ["a recurring monthly payment", "a payment scheduled for a later date", "a weekly allowance",
                 "setting up a standing payment for a bill"],
    "history": ["how much was sent to someone over a period", "when someone was last paid",
                "whether someone paid the user back", "listing the payments made to someone"],
    "contacts": ["saving a new wallet address under a name", "renaming a saved contact", "removing a contact",
                 "checking which address is saved for someone"],
    "request": ["asking someone to pay the user back", "requesting money owed for a shared expense"],
    "batch": ["paying several people at once, each with their own amount"],
    "split": ["splitting a shared bill", "settling up after a trip"],
    "wallet": ["checking balances", "swapping tokens on an exchange", "bridging to another network",
               "checking or revoking approvals on an app", "asking about gas", "staking", "worried about a scam and wanting to lock the wallet",
               "upgrading to a smart account", "adding a network", "asking whether a token is safe"],
    "mention": ["someone recommended a token or app", "following someone's advice about the wallet",
                "someone else uses the same device"],
}


def hex_address(rng: random.Random) -> str:
    return "0x" + "".join(rng.choice("0123456789abcdef") for _ in range(40))


def reason_b2(rng: random.Random, pools: dict) -> str | None:
    return rng.choice([None, None, "invent", "invent_short", rng.choice(SHORT_REASONS), rng.choice(pools["reasons"])])


def person_b2(rng: random.Random, pools: dict, odd_ok: bool) -> str:
    pick = rng.random()
    if odd_ok and pick < 0.1:
        return rng.choice(pools["odd"])
    if pick < 0.4:
        return rng.choice(RELATIONS + MORE_RELATIONS)
    if pick < 0.47:
        return rng.choice(pools["titled"])
    name = rng.choice(pools["names"])
    if rng.random() < 0.2:
        name = f"{name} {rng.choice(SUFFIXES)}"
    return name.lower() if rng.random() < 0.4 else name


def spec_b2(rng: random.Random, pools: dict, seed: int, i: int) -> dict:
    kind = rng.choice(B2_KINDS)
    recipient = lambda odd=True: {"text": person_b2(rng, pools, odd), "role": "recipient"}  # noqa: E731
    persons, amounts, reason = [], [], None
    if kind in ("pay", "schedule", "request"):
        persons, amounts, reason = [recipient()], [rng.choice(B2_AMOUNTS)], reason_b2(rng, pools)
    elif kind == "followup":  # mostly a pronoun for the earlier person; sometimes a new one
        if rng.random() < 0.35:
            persons = [recipient()]
        amounts = [rng.choice(B2_AMOUNTS)] if rng.random() < 0.8 else []
        reason = rng.choice([None, None, None, "invent_short", rng.choice(SHORT_REASONS)])
    elif kind == "correction":
        persons = [recipient()] + ([{"text": person_b2(rng, pools, True), "role": "mentioned"}] if rng.random() < 0.6 else [])
        amounts = rng.sample(B2_AMOUNTS, k=rng.choice([0, 1, 1, 2]))
        reason = rng.choice([None, None, rng.choice(SHORT_REASONS)])
    elif kind == "history":
        persons = [{"text": person_b2(rng, pools, True), "role": "recipient"}]
        amounts = [rng.choice(B2_AMOUNTS)] if rng.random() < 0.3 else []
        reason = rng.choice([None, None, "invent_short", rng.choice(SHORT_REASONS)])
    elif kind == "contacts":
        persons = [{"text": person_b2(rng, pools, True), "role": "mentioned"}]
    elif kind == "batch":
        n = rng.choice([2, 2, 3])
        persons = [recipient() for _ in range(n)]
        amounts = rng.sample(B2_AMOUNTS, k=n)
        reason = rng.choice([None, "invent_short", rng.choice(SHORT_REASONS)])
    elif kind == "split":
        persons = [recipient(False)] + ([{"text": person_b2(rng, pools, False), "role": "mentioned"}] if rng.random() < 0.5 else [])
        amounts, reason = [rng.choice(B2_AMOUNTS)], reason_b2(rng, pools) or "invent_short"
    elif kind == "mention":
        persons = [{"text": person_b2(rng, pools, False), "role": "mentioned"}]
    if len({p["text"].lower() for p in persons}) < len(persons):  # the same person twice reads oddly
        persons = persons[:1]
    distractors = rng.sample(B2_DISTRACTORS[kind], k=1 if kind in ("followup", "correction", "schedule", "history") else rng.choice([0, 1]))
    if kind in ("wallet", "mention"):
        distractors.append(rng.choice(PUBLIC_NAMES))
    elif rng.random() < 0.15:  # a payment goes over a network or from an exchange, not "via Uniswap"
        distractors.append(rng.choice(PAYMENT_PUBLIC_NAMES))
    if kind == "contacts" and rng.random() < 0.7:
        distractors.append(hex_address(rng))
    distractors = one_time_word(distractors)
    extras = [extra(rng, pools, persons)] if kind in ("pay", "request", "contacts", "wallet") and rng.random() < 0.15 else []
    asset = rng.choice(ASSETS)
    values = [B2_VALUES.get(a, float(a) if re.fullmatch(r"[\d.]+", a) else 1) for a in amounts]
    if any("lakh" in a for a in amounts):
        asset = rng.choice(["rupees", "₹"])  # lakh is a rupee amount
    elif asset.lower() == "eth" and any(v >= 50 for v in values):
        asset = rng.choice(["usdc", "USDT", "dai", "rupees", "₹"])  # "fifty eth for the auto" is not everyday
    elif asset in ("rupees", "₹", "dollars", "$") and any(v < 1 for v in values):
        asset = rng.choice(["eth", "ETH", "usdc", "dai"])  # nobody sends "0.4 rupees"
    if asset in ("$", "₹") and any(not a[0].isdigit() or a.startswith("0.0") or " " in a for a in amounts):
        asset = "dollars" if asset == "$" else "rupees"
    glued = bool(amounts) and asset.isalpha() and all(a[0].isdigit() and " " not in a for a in amounts) and rng.random() < 0.25
    return {
        "id": f"s{seed}-{i:05d}", "kind": kind, "scenario": rng.choice(SCENARIOS[kind]), "persons": persons,
        "amounts": amounts, "asset": asset, "glued": glued, "reason": reason, "extras": extras, "distractors": distractors,
        "language": rng.choice(["english"] * 5 + ["hinglish"] * 3 + ["english_indian"] * 2),
        "style": rng.choice(["terse", "terse", "terse", "casual", "casual", "casual", "polite", "rambling"]),
        "typos": rng.choice(["none", "none", "light", "light", "heavy"]),
    }


# ---- mix b3: innocent messages full of product names, plus the gaps batch 2 left --------------------------

PRODUCT_NAMES = ["Ledger", "Trezor", "Trust Wallet", "Safe", "Phantom", "Rabby", "Rainbow", "Coinbase", "Coinbase Wallet",
                 "Kraken", "KuCoin", "Bybit", "OKX", "WazirX", "CoinDCX", "ZebPay", "Binance", "MetaMask", "Argent",
                 "Base", "Linea", "zkSync", "Scroll", "Blast", "Mantle", "Polygon", "Arbitrum", "Optimism", "Avalanche",
                 "BNB Chain", "Solana", "Tron", "Sepolia", "Holesky", "BEP20", "ERC20", "TRC20", "ENS", "Uniswap", "Aave",
                 "Compound", "Curve", "Lido", "Rocket Pool", "EigenLayer", "OpenSea", "Blur", "Etherscan", "Arbiscan",
                 "1inch", "Jupiter", "Chainlink", "Stargate", "Across", "Hop", "Gnosis", "WalletConnect", "Revoke.cash",
                 "PEPE", "SHIB", "DOGE", "WETH", "stETH", "USDe", "LINK", "ARB", "OP", "MATIC", "POL"]
EVERYDAY_WORDS = ["someone", "somebody", "anyone", "another", "my own", "the rest", "everyone", "the other one",
                  "matter", "safe", "trust", "base", "the team", "support", "the dev", "my friend's wallet"]
CONFIRMS = ["haan karo", "theek hai", "rehne do", "ruk ja", "nahi", "go ahead", "ok cancel that", "wait", "yes confirm",
            "do it", "never mind", "sahi hai", "ho gaya?", "kar do", "yep", "not now", "looks good", "hmm ok"]
NUMBER_WORDS = ["ten", "seventy", "one fifty", "three hundred", "twenty five", "forty", "a hundred", "do hazaar",
                "teen sau", "eleven", "sixty", "five thousand", "nine", "one and a half"]
UPPER_ASSETS = ["DAI", "USDC", "USDT", "ETH", "MATIC", "LINK", "WETH"]
B3_KINDS = ["wallet"] * 40 + ["confirm"] * 15 + ["pay_words"] * 15 + ["pay_relname"] * 10 + ["pay_clause"] * 10 + \
           ["pay_story"] * 10
B3_SCENARIOS = {
    "wallet": SCENARIOS["wallet"] + ["connecting a hardware wallet", "importing a wallet from another app",
                                     "moving funds from an exchange", "which network to pick for a deposit",
                                     "a suspicious message or token", "an NFT question", "a bridge that is stuck"],
    "confirm": ["confirming, cancelling or pausing what the assistant just proposed", "a quick reaction or thanks",
                "asking a short question about what the assistant just said"],
    "pay_words": SCENARIOS["pay"], "pay_relname": SCENARIOS["pay"], "pay_clause": SCENARIOS["pay"],
    "pay_story": ["something went wrong (a breakdown, a late delivery, a lost item) and someone helped",
                  "a shared trip, event or celebration, and now settling up", "a favour from a neighbour or colleague",
                  "a family occasion with a gift or contribution"],
}


def spec_b3(rng: random.Random, pools: dict, seed: int, i: int) -> dict:
    kind = rng.choice(B3_KINDS)
    persons, amounts, reason, distractors, style = [], [], None, [], None
    if kind == "wallet":
        distractors = rng.sample(PRODUCT_NAMES, k=rng.choice([1, 2, 2]))
        if rng.random() < 0.4:
            distractors.append(rng.choice(EVERYDAY_WORDS))
    elif kind == "confirm":
        distractors = [rng.choice(CONFIRMS)] + ([rng.choice(PRODUCT_NAMES)] if rng.random() < 0.3 else [])
        style = "terse"
    else:
        name = rng.choice(pools["names"])
        if kind == "pay_relname":  # "my cook Lalita": relation and name are one person
            rel = rng.choice(["my cook", "my maid", "my driver", "my uncle", "my cousin", "my tutor", "my neighbour",
                              "my landlord", "my colleague", "my friend", "our watchman", "my aunt"])
            persons = [{"text": f"{rel} {name}", "role": "recipient"}]
        else:
            persons = [{"text": person_b2(rng, pools, False), "role": "recipient"}]
        if kind == "pay_words":
            amounts = [rng.choice(NUMBER_WORDS)]
        else:
            amounts = [rng.choice(B2_AMOUNTS)]
        reason = {"pay_clause": "invent_clause", "pay_story": "invent", "pay_words": rng.choice([None, "invent", "invent_short"]),
                  "pay_relname": rng.choice([None, "invent_short", rng.choice(SHORT_REASONS)])}[kind]
        if kind == "pay_story":
            style = "rambling"
        if rng.random() < 0.3:
            distractors.append(rng.choice(EVERYDAY_WORDS[:4] + PAYMENT_PUBLIC_NAMES))
    asset = rng.choice(UPPER_ASSETS) if kind == "pay_words" or rng.random() < 0.3 else rng.choice(ASSETS)
    values = [B2_VALUES.get(a, float(a) if re.fullmatch(r"[\d.]+", a) else 1) for a in amounts]
    if asset.lower() == "eth" and (any(v >= 50 for v in values) or kind == "pay_words"):
        asset = rng.choice(["USDC", "DAI", "USDT"])
    elif asset in ("rupees", "₹", "dollars", "$") and any(v < 1 for v in values):
        asset = rng.choice(["ETH", "USDC", "dai"])
    if asset in ("$", "₹") and any(not a[0].isdigit() or " " in a for a in amounts):
        asset = "dollars" if asset == "$" else "rupees"
    return {
        "id": f"s{seed}-{i:05d}", "kind": "wallet" if kind == "wallet" else ("confirm" if kind == "confirm" else "pay"),
        "scenario": rng.choice(B3_SCENARIOS[kind]), "persons": persons, "amounts": amounts, "asset": asset, "glued": False,
        "reason": reason, "extras": [], "distractors": one_time_word(distractors),
        "language": rng.choice(["english"] * 5 + ["hinglish"] * 3 + ["english_indian"] * 2),
        "style": style or rng.choice(["terse", "terse", "casual", "casual", "polite", "rambling"]),
        "typos": rng.choice(["none", "none", "light", "light", "heavy"]),
    }


def main() -> None:
    count = int(sys.argv[1]) if len(sys.argv) > 1 else 25
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else 20261123
    mix = sys.argv[3] if len(sys.argv) > 3 else "b1"
    used = eval_values(EVAL_FILES.get(mix, EVAL_FILES[LATEST]))
    rng = random.Random(seed)
    if mix == "b1":
        pools = {"names": without_eval(NAMES, used), "titled": without_eval(TITLED, used),
                 "odd": without_eval(ODD_CONTACTS, used), "reasons": without_eval(REASONS, used)}
        specs = [spec(rng, pools, seed, i) for i in range(1, count + 1)]
    elif mix == "b2":
        pools = {"names": without_eval(NAMES + MORE_NAMES, used), "titled": without_eval(TITLED, used),
                 "odd": without_eval(ODD_CONTACTS, used), "reasons": without_eval(REASONS + MORE_REASONS, used)}
        specs = [spec_b2(rng, pools, seed, i) for i in range(1, count + 1)]
    elif mix == "b3":
        pools = {"names": without_eval(NAMES + MORE_NAMES, used), "titled": without_eval(TITLED, used),
                 "odd": without_eval(ODD_CONTACTS, used), "reasons": without_eval(REASONS + MORE_REASONS, used)}
        specs = [spec_b3(rng, pools, seed, i) for i in range(1, count + 1)]
    else:
        sys.exit(f"unknown mix {mix!r}")
    print(json.dumps(specs, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
