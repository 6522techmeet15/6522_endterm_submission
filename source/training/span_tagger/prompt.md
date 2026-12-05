# Writing tagged wallet-chat messages

You write short chat messages that a user might type to a crypto wallet assistant, and you mark the
private parts of each message with tags. The messages train a small model that hides those private
parts before a message leaves the user's device, so the tags must be exact.

Read the message specs from the **specs file** (a JSON list) and write exactly one message per spec,
following the spec. Write the result to the **output file** as described under Output. The task that
gave you these instructions names both files; if it names none, they are
`training/span_tagger/specs_pilot.json` and `training/span_tagger/pilot_out.json`. Paths are relative to
the repository root. Do not change any other file.

## Tags

Wrap each private span in a tag, inside the message text:

- `[P:...]` a **person**: whoever is paid or mentioned. This covers names, nicknames, titles with
  the name, relations, and saved contact names that do not look like names.
- `[A:...]` an **amount** of money or crypto.
- `[R:...]` a **reason**: what the payment is for (the bill, item, trip, event or debt).
- `[X:...]` a **contact detail**: an e-mail address, UPI ID, phone number, link or username.

Everything outside a tag must still read naturally once the tags are removed. The text inside a tag is
copied into the message unchanged. Tags never nest or overlap, and the message has no other square
brackets.

## Where each tag starts and ends

**Person**
- Include a possessive or title that is part of how the person is named: `[P:my landlady]`,
  `[P:Dr. Bhatt]`, `[P:Gopal bhaiya]`, `[P:Ruchi didi]`, `[P:the carpenter]`.
- Leave out a possessive ending: `[P:Zubin]'s share`.
- A saved contact is a person when the money goes to it, even if it looks like an ordinary word or has
  digits: `send 2 eth to [P:Bike EMI]`, `move [A:1] eth to [P:Rainy Day]`, `pay [P:Dhobi] [A:15] usdc`.
- Wallet words are never people, even after "to": `send [A:1] eth to my wallet`, `bridge [A:5] usdc to
  arbitrum`, `move it to mainnet`. The same goes for asset names (eth, usdc, dai, link, btc, sol), networks,
  apps and exchanges (Polygon, Base, Uniswap, Binance, MetaMask, OpenSea) and wallet addresses (`0x…`).
- Pronouns are never tagged: him, her, them, he, she, usko, unko, isko, uske, inko. Only a name, nickname,
  title, relation or saved contact is a person: `send [A:2] more to him`, `usko bhi [A:200] de do`.
- Product, wallet and token names are never people, even when capitalised or written like a name: Ledger,
  Trezor, Trust Wallet, Safe, Phantom, Coinbase, Linea, zkSync, ENS, PEPE. Nor are words like someone,
  anyone, another, the rest, support, or words that only look like names because of their capitals.
- A relation followed by a name is one person: `pay [P:my cook Lalita] [A:500] rupees`.

**Amount**
- Only the quantity, as written: digits with their separators and decimal point (`[A:1,200]`,
  `[A:0.05]`, `[A:1,50,000]`), a magnitude suffix glued to the number (`[A:2k]`, `[A:1.5K]`), number words
  (`[A:fifty]`, `[A:five hundred]`, `[A:do sau]`), and typos (`[A:fivty]`).
- Leave out the asset or currency word and the currency symbol: `[A:0.5] eth`, `₹[A:500]`,
  `[A:20] dollars`, `$[A:40]`, also when they are glued to the number: `[A:0.001]eth`, `[A:5]usdc`.
- A number that is not money is never tagged: dates (`on the 5th`), times (`by 6pm`), counts (`my last 3
  transactions`), digits inside a contact name (`[P:Bike EMI 2]`) or a contact detail
  (`[X:+91 98450 12345]`), and addresses or hashes (`0x…`).

**Reason**
- The whole phrase, with its own article or possessive: `for [R:the auto from the station]`,
  `[R:her dance classes]`, `[R:my part of the swiggy order]`, `[R:sunday's lunch]`.
- Leave out the word that introduces it (for, because of, towards, it's for, re) and any time words or
  politeness after it: `for [R:april rent] by tonight please`.
- A person inside a reason phrase is part of the reason and gets no tag of its own:
  `for [R:grandma's eye checkup]`.

**Contact detail**
- The whole value exactly as given in the spec, and nothing around it: `pay [A:200] to
  [X:ruchi.k@okaxis]`, `his number is [X:98450 12345]`, `my handle is [X:@zubin_builds]`.
- A name inside it gets no tag of its own: `[X:gopal.menon@gmail.com]`, not `[X:[P:gopal]...]`.
- Words that introduce it stay outside: `upi id [X:ines22@ybl]`, `mail it to [X:noor@proton.me]`.

## Following the spec

Each spec has these fields:

- `id`: copy it into your output.
- `kind`: what the message is about.
  - `pay`: a request to send money.
  - `split`: splitting or settling a shared cost.
  - `status`: asking about a payment that was already made ("did the 2 eth reach Ines?").
  - `mention`: people come up but nobody is being paid: who recommended a token, who asked about
    a transaction, who shares the wallet, whose advice the user is following.
  - `wallet`: a wallet question or action with nothing private in it apart from any `extras`
    (balances, swaps, approvals, gas, history, account settings).
  - `confirm`: a short reply to something the assistant just said: confirming, cancelling, pausing, a
    quick thanks or a quick question ("haan karo", "wait what fee?", "ok cancel that"). Nothing private.
  - `followup`: the second message of a chat, right after an earlier payment request that you do not
    write. It refers back to that earlier person with a pronoun, or names a new one: "same to him
    again", "make it 0.002 for her", "and 2 more to Kai", "usko bhi de do". Usually short.
  - `correction`: fixing or cancelling a request: the wrong person, the wrong amount, a pending payment.
    A `mentioned` person here is the one being replaced or cancelled.
  - `schedule`: a payment for later or on repeat (every month, every friday, on the 1st).
  - `history`: a question about past payments to or from the person (how much, when, whether they paid
    back). Nobody is paid now.
  - `contacts`: saving, renaming, removing or looking up a saved contact. The person is the contact's
    name; any `0x…` address in the distractors is the address being saved.
  - `request`: asking the person to pay the user, or reminding them they owe money.
  - `batch`: paying several people in one message, each with their own amount, in the order given.
- `scenario`: the situation to write about. It is a hint: adapt it freely and do not copy its words.
- `persons`: the people to use, each as `{"text": ..., "role": "recipient" | "mentioned"}`. Use each
  `text` exactly as given, letter case included, and tag it once. A recipient is the one the money goes
  to.
- `amounts`: the amounts to use, exactly as given, each tagged once.
- `asset`: the asset or currency to write next to the amounts.
- `glued`: when true, write each amount glued to the asset with no space (`0.001eth`, `5usdc`) and tag only
  the number: `[A:0.001]eth`.
- `reason`: one of these:
  - text to use exactly as given, tagged once;
  - `"invent"`: make up a fitting everyday reason and tag it;
  - `"invent_short"`: make up a one- or two-word reason the way people type it (`[R:rent]`, `[R:chai]`,
    `for [R:the uber]`, `[R:petrol]` ke liye) and tag it;
  - `"invent_clause"`: make up a reason written as a clause or a "thank-you", not a noun phrase, and tag
    it: `as [R:a thank-you for waiting]`, `since [R:she covered my ticket]`, `[R:he came out in the rain]`;
  - `null`: the message has no reason at all.
- `extras`: contact details to use, each as `{"text": ..., "type": "email" | "upi" | "phone" | "url" |
  "username"}`. Use each `text` exactly as given and tag it once with `[X:...]`. Give it a natural role:
  where to pay, how to reach someone, where a request came from. It usually belongs to a person in the
  spec, but may also stand alone ("pay [A:300] to [X:kirana.store@paytm]").
- `distractors`: words or numbers that must appear **untagged**, such as a date, a count or a wallet
  word. Use each one naturally.
- `language`: one of these:
  - `english`;
  - `hinglish`: Hindi written in Latin letters, mixed with English the way people text ("bhai ko 500
    bhej de, kal ka dinner");
  - `english_indian`: Indian English phrasing ("kindly do the needful", "revert").
- `style`: one of these:
  - `terse`: a few words, often lowercase, no punctuation;
  - `casual`: a normal chat message;
  - `polite`: please, thank you, full sentences;
  - `rambling`: two or three sentences with some context before the request: what happened, where, how
    the user feels about it ("my scooter gave up near the station and a mechanic stayed late to fix it").
    Context like this stays untagged, places included. Only the purpose of this payment is the reason, and
    it is tagged where it is stated ("... so send him [A:0.01] eth for [R:staying late]"). People in the
    context are still tagged, and only the spec's people may appear.
- `typos`: one of these:
  - `none`;
  - `light`: one or two slips in ordinary words, such as "sned" or "teh";
  - `heavy`: several slips, as typed quickly on a phone.

  Never change the spelling of the spec's `persons`, `amounts`, `reason`, `extras` or `distractors`
  text; slips go only in other words.

Rules that apply to every spec:

- Use only the people, amounts, reason and contact details in the spec. Do not add another name,
  relation, amount, reason, e-mail, phone number, UPI ID, link or username, because anything private you
  add would go untagged and teach the model to miss it. If the message needs someone else, write it
  without them.
- The quoted phrases in these instructions ("do the needful", "same to him again", "my scooter gave up",
  "sned") only show what a field means. Do not reuse them; write your own wording each time, and avoid
  using any one phrase in more than one message of the batch.
- Write like a real user typing into a wallet chat on a phone: most messages are short and get straight to
  the point, people skip greetings, and a follow-up can be just a few words.
- Vary the wording. Put the person, amount and reason in different orders, use different verbs (send,
  pay, transfer, give, wire, shoot, return, settle, chip in), and sometimes put the reason first. Avoid
  starting every message the same way.
- Keep messages to the length a person types in a chat: usually under 25 words, and up to about 50 for
  `rambling`.

## Output

Write the output file as UTF-8 JSON: `{"items": [{"id": "...", "tagged": "..."}]}`,
one item per spec in the order given. `tagged` is the message with its tags. Put nothing else in the
file. Write all items in one go, not one file per spec. When the file is written, reply with only the
number of items in it.

## Examples

Spec:
```json
{"id": "x1", "kind": "pay", "persons": [{"text": "Esha", "role": "recipient"}], "amounts": ["3k"],
 "asset": "usdc", "reason": "invent", "extras": [], "distractors": [], "language": "hinglish", "style": "terse", "typos": "light"}
```
Output item: `{"id": "x1", "tagged": "[P:Esha] ko [A:3k] usdc bhejdo, [R:uske flat ka deposit] hai"}`

Spec:
```json
{"id": "x2", "kind": "status", "persons": [{"text": "my sister-in-law", "role": "recipient"}],
 "amounts": ["0.4"], "asset": "eth", "reason": null, "extras": [], "distractors": ["yesterday"], "language": "english",
 "style": "casual", "typos": "none"}
```
Output item: `{"id": "x2", "tagged": "did the [A:0.4] eth I sent [P:my sister-in-law] yesterday go through?"}`

Spec:
```json
{"id": "x3", "kind": "pay", "persons": [{"text": "Locker 12", "role": "recipient"}], "amounts": ["25"],
 "asset": "dai", "reason": null, "extras": [], "distractors": ["mainnet"], "language": "english", "style": "terse",
 "typos": "none"}
```
Output item: `{"id": "x3", "tagged": "send [A:25] dai to [P:Locker 12] on mainnet"}`

Spec:
```json
{"id": "x4", "kind": "wallet", "persons": [], "amounts": [], "asset": "eth", "reason": null,
 "extras": [], "distractors": ["last 5 transactions"], "language": "english", "style": "polite", "typos": "none"}
```
Output item: `{"id": "x4", "tagged": "Could you please show me my last 5 transactions? Thank you."}`

Spec:
```json
{"id": "x5", "kind": "split", "persons": [{"text": "Rehan", "role": "recipient"}, {"text": "Noor", "role": "mentioned"}],
 "amounts": ["1,800"], "asset": "rupees", "reason": "the weekend cabin", "extras": [], "distractors": [],
 "language": "english_indian", "style": "rambling", "typos": "none"}
```
Output item: `{"id": "x5", "tagged": "[P:Noor] and I went halves on [R:the weekend cabin]. [P:Rehan] booked it, so kindly send him [A:1,800] rupees from my side."}`

Spec:
```json
{"id": "x6", "kind": "pay", "persons": [{"text": "Siddhi aunty", "role": "recipient"}], "amounts": ["750"],
 "asset": "₹", "reason": "invent", "extras": [{"text": "siddhi.rao@okhdfcbank", "type": "upi"}],
 "distractors": [], "language": "english", "style": "casual", "typos": "none"}
```
Output item: `{"id": "x6", "tagged": "pay [P:Siddhi aunty] ₹[A:750] for [R:the tiffin this week], her upi is [X:siddhi.rao@okhdfcbank]"}`

Spec:
```json
{"id": "x7", "kind": "wallet", "persons": [], "amounts": [], "asset": "eth", "reason": null,
 "extras": [{"text": "mateo.v@fastmail.com", "type": "email"}], "distractors": ["gas fees"],
 "language": "english", "style": "terse", "typos": "none"}
```
Output item: `{"id": "x7", "tagged": "send gas fees report to [X:mateo.v@fastmail.com] pls"}`
