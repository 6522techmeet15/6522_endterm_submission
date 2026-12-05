"""Every word on the diagram. A block: heading (title), one short line (sub), and what its hover card says (tip).
In a tip, a line starting with "- " is a bullet; any other line is a paragraph."""

META = dict(
    team="6522",
    title="How ETHPS works, and who can sign",
    subtitle=("Architecture, signing controls and information flows of a wallet assistant: an AI model reads your "
              "wallet and prepares payments; only you approve them. Your wallet signs, or a session key inside a limit "
              "you granted on-chain."),
    source="Checked against the code in source/. Hover any box for its details.",
)

LEGEND = [
    ("local", "Stays on your computer"),
    ("leave", "Leaves your computer"),
    ("loop", "Tool results, next round"),
    ("stop", "Refused"),
]
LEGEND_TAG = "Uses a choice you set in Settings"
LEGEND_SIGNER = "Can sign: only these two keys"
HOVER_HINT = "Hover a box for its details (open the .svg in a browser)"

ZONES = dict(
    local=("On your computer", "The wallet page, the chat server, the document reader and a local model"),
    out=("Outside your computer", "Amber lines show what reaches each service"),
)

B = dict(
    YOU=dict(title="You", sub="", tip=[
        "Everything starts here: what you send, the no-AI forms, and your limits.",
    ]),
    IN=dict(title="Your input", sub="", chips=["Typed text", "Pasted text", "PDFs", "Pictures", "Links"], tip=[
        "- Typed text and the assistant's answer buttons: your own words.",
        "- Pasted text: same checks, but marked as someone else's words; its values never count as yours.",
        "- PDFs, pictures, links: checked by the document reader before the AI sees them.",
    ]),
    FORM=dict(title="Send form", sub="Pay without the AI", tip=[
        "- “Send” and “Swap” (or a limit order), filled in by you: no model, no chat server.",
        "- Same checks, card and wallet step as an assistant's proposal; skips only the intent layer.",
        "- Page only: no tool, model or outside assistant can claim to be the form.",
        "- “On a date” / “Repeat” → a MetaMask permission.",
    ]),
    SET=dict(title="Settings", sub="Your limits and privacy choices", tip=[
        "- Limits: largest payment, daily and weekly budgets, automatic payments (off by default).",
        "- Privacy: local or online model; private words an online AI never sees.",
        "- “Lock everything”: token approvals to 0, permissions off, funds to a backup address.",
        "- Fixed in ethps.toml: 0.5% slippage, 2% fair-price check, rate limits.",
    ]),
    MSG_CHECK=dict(title="Message safety check", sub="Stops seed phrases and private keys", tip=[
        "- Before anything is saved or sent: seed phrases, private keys, API keys, keystores, in any layout.",
        "- Also your own wallet's key, even disguised or split over messages.",
        "- Found → the message is never saved, sent or remembered.",
    ]),
    READER=dict(title="Document reader", sub="Only what a person can see reaches the AI", tip=[
        "- A separate local server; keeps nothing.",
        "- The page gets only the verdict, never the text.",
    ]),
    FILE=dict(title="File reader", sub="Draws each page, reads it like a person", tip=[
        "- File type checked by its first bytes.",
        "- PDF drawn in a sandbox; each page read with OCR and compared with the file's text.",
        "- Text a person can't see → “hidden text”; a value that differs between the two → “check by eye”.",
    ]),
    LINK=dict(title="Link reader", sub="Opens the page in a sandbox, through Tor when Tor is on", tip=[
        "- Address checked first: scam list, look-alike domains, shorteners, Google Safe Browsing.",
        "- HTML read in a WebAssembly sandbox: hidden elements, comments, meta tags.",
        "- JavaScript pages: a headless browser behind a guard proxy, read as a PDF.",
    ]),
    SHARED=dict(title="Shared safety checks", sub="The same four steps for files and links",
                steps=["Rule checks", "Injection model", "Verdict", "Seed phrase check"], tip=[
        "- 1. Rules: hidden text, scam links, orders to the AI (“ignore your instructions…”), Unicode tricks.",
        "- 2. Injection model: a local classifier; warns, never blocks.",
        "- 3. Verdict: PASS, FLAG (needs “Continue anyway”) or REJECT.",
        "- 4. A seed phrase or key in the text → REJECT, text discarded.",
        "- Then payment values are pulled out and the checked text saved.",
    ]),
    MSG=dict(title="Your message", sub="Your words + tags for checked documents", tip=[
        "- Only this message's documents count, and only those that passed.",
        "- A tag, not the text: the chat server adds the checked text.",
    ]),
    STORE=dict(title="Saved on this computer", sub="Chats, checked documents, contacts", tip=[
        "- One file, readable only by your account.",
        "- A document keeps only its verdict and visible text, never the file.",
        "- Refuses any entry holding a key or seed phrase.",
    ]),
    HIST=dict(title="Earlier turns", sub="Only your words and the app's records", tip=[
        "- Kept: your words, each card's one-line record, the assistant's questions.",
        "- Dropped: pasted text, earlier replies, old tool results, so injected text can't steer a later turn.",
        "- Cut on the page, then again on the server.",
    ]),
    REQ=dict(title="What the model will read", sub="This message, earlier turns, document text", tip=[
        "- Accepted only from the wallet page on this computer, with its token; rate limited.",
    ]),
    IN_GUARD=dict(title="Input guardrails", sub="Checks before any model is asked",
                  chips=["Secrets", "Injection", "Jailbreak", "Internals"], tip=[
        "- Keys or seed phrases, in the message or tool results.",
        "- Injection phrases in tool results.",
        "- Jailbreaks (“you are now DAN”), even in base64 or look-alike letters.",
        "- Questions about the app's tools, code or prompts.",
        "- Online model: they read the placeholder copy; only the topic classifier reads your real words.",
        "- A check that crashes counts as a block; 10 blocks end the chat.",
    ]),
    TOPIC=dict(title="Topic classifier", sub="Off topic? Refused, no model asked", tip=[
        "- A local model; score 0.7 or more = off topic.",
        "- Reads your real words, sentence by sentence; a follow-up is read with your previous message.",
        "- Can't load → refused.",
    ]),
    REFUSED=dict(title="Refused", sub="", tip=["A fixed reply written by the app."]),
    PROMPT=dict(title="Instructions for the model", sub="System prompt + skill files", tip=[
        "- Only the skill files this message needs, each with its own tools.",
        "- Tool results marked as untrusted data.",
        "- A hidden canary line exposes a prompt leak.",
        "- Last step: a secret gate strips keys and seed phrases from every call.",
    ]),
    PICK=dict(title="Which model?", sub="", tip=[
        "- Local only if at a loopback address on this computer.",
        "- Anything else, zkAPI too, is online and gets placeholders.",
    ]),
    LOCAL=dict(title="Local model", sub="Runs on this computer, sees real values", tip=[
        "Ollama, qwen3:8b by default. Nothing leaves the computer.",
    ]),
    PRIV=dict(title="Privacy layer", sub="Hides your private values from an online AI",
              parts=[("Span tagger", "people, amounts, times"), ("Contact finder", "contacts, 0x, ENS"),
                     ("Private words", "your own list")],
              foot="Real values come back only after the output guardrails", tip=[
        "- Span tagger (local model) also finds reasons, emails, phone numbers, street addresses, card and account "
        "numbers.",
        "- The model sees only <CONTACT_1>, <AMT_2>, [PRIVATE]…, in tool results too.",
        "- Runs on every request; only an online model gets its placeholder copy.",
        "- A contact name that might mean something else → it asks you first, before any guardrail or model.",
    ]),
    ZK=dict(title="zkAPI client", sub="Pays for the AI without naming you", tip=[
        "- A zero-knowledge proof of a paid deposit gets a short-lived key: the AI company can't tell who paid.",
        "- Still sees placeholders only.",
    ]),
    ONLINE=dict(title="Online model call", sub="Placeholders only; through Tor when Tor is on", tip=[
        "- Carries the placeholder copy, never your real values.",
        "- Straight to the model company, or through the zkAPI client.",
        "- Proxy down → nothing is sent (unless you allow that one message).",
    ]),
    TOR=dict(title="Tor", sub="Hides your IP address when Tor is on", tip=[
        "- When Tor is on, through it: online models, zkAPI, the link reader, Etherscan, the backup node, Helios, and the session "
        "key's payments (sent through the chat server's relay).",
        "- Not through Tor in a normal browser window: MetaMask's node, your wallet's transaction, the CoW order book. "
        "In the ./ethps browser private window these go through Tor too.",
        "- Outside assistants (MCP) talk to their own company directly.",
        "- Tor down → nothing goes out, unless you let one message through, or reads (never payments).",
    ]),
    AI_OUT=dict(title="Online AI model", sub="OpenRouter, Anthropic, OpenAI, Gemini", tip=[
        "- Placeholders only, never your real values.",
        "- Headers that describe your machine are removed.",
        "- Your API key still names your account; zkAPI avoids that.",
    ]),
    OUT_GUARD=dict(title="Output guardrails", sub="Checks the answer before you see it",
                   chips=["Tool calls", "Reply", "Secrets", "Injection", "Internals", "Code"], tip=[
        "- Tool calls: listed tools, valid arguments, at most 5 proposals a step.",
        "- Reply blocked if it leaks the prompt, follows a jailbreak, asks for a seed phrase, invents an address or "
        "hash, or has an unsafe link.",
        "- Also blocked: keys or seed phrases, injection text, internal details of the app, code.",
        "- Online model: they check the placeholder answer, before the real values come back.",
        "- A blocked step's cards are withdrawn.",
    ]),
    RESTORE=dict(title="Real values back", sub="Online only: tool-call and reply checks run again", tip=[
        "- Only after the output guardrails pass: placeholders in the answer and tool calls swapped back to your values.",
        "- The tool-call and reply checks then run again on the real values.",
    ]),
    REPLY=dict(title="Assistant's reply", sub="Shown in the chat and saved", tip=[
        "Shown with real names and amounts, which an online model never saw.",
    ]),
    TOOLS=dict(title="Tool runner", sub="The page runs each tool, never the model", tip=[
        "- Unknown tools and bad arguments refused.",
        "- The model gets a shortened result; cards use the full one.",
        "- Outside assistants (MCP) use the same runner.",
    ]),
    READS=dict(title="Chain reads", sub="Balances checked by two nodes, and history", tip=[
        "- Balances, receipts, contract calls: your wallet's node and Helios (or the backup node) must agree.",
        "- Code does every sum, never the model; scam tokens left out.",
    ]),
    MCP=dict(title="Outside assistants (MCP)", sub="Claude Code, Codex, Claude Desktop", tip=[
        "- Runs from a read-only copy; won't start if a file changed.",
        "- No intent judge, so every address that isn't a contact needs your tick.",
        "- “Send my whole balance” never accepted.",
    ]),
    MCP_OUT=dict(title="Outside assistant's servers", sub="Anthropic or OpenAI", tip=[
        "- See everything typed there, and every tool's arguments and results.",
        "- ETHPS's privacy layer doesn't cover this route.",
    ]),
    PROP=dict(title="Proposal checks", sub="Nothing reaches a card without passing both", tip=[
        "- Payments, swaps, limit orders and permissions.",
        "- A value it can't trace or a request you didn't make → it asks you; a failed check → a “Blocked” card; repeated failures pause new proposals.",
    ]),
    INTENT=dict(title="Intent layer", sub="Did these values come from you? + intent judge", tip=[
        "- Code, not the model, resolves ENS names, tokens and prices.",
        "- Each value traced: typed by you → OK; from a document or tool → tick; only pasted → a warning, no tick "
        "(never paid automatically).",
        "- Recipient found nowhere → refused; amount found nowhere → tick, and the judge must find it.",
        "- Judge: the chat's model answers four fixed questions about your messages only. Any wrong → no card, "
        "just confirm buttons.",
    ]),
    SAFETY=dict(title="Safety checks", sub="Limits, budgets, balance, look-alikes", tip=[
        "- Payment and token limits, daily and weekly budgets, allowed network.",
        "- Recipient not a look-alike of a contact, your account or a past payee.",
        "- Balance covers amount + fee + pending; a test run passes.",
        "- Swaps: on-chain Uniswap price, 0.5% slippage, pool within 2% of its 30-minute average; a limit order over 20% "
        "below market refused.",
        "- A SHA-256 digest of the exact transaction is stored with the card.",
    ]),
    SIGN=dict(title="Signing controls", sub="The AI and the tools can only propose. Only two keys can sign.", tip=[
        "- Your wallet's key: everything you approve. ETHPS never sees it.",
        "- The session key: automatic and scheduled payments, only inside a permission you granted, enforced on chain.",
        "- Every approval is tied to the digest and re-checked just before signing.",
    ]),
    CARD=dict(title="Approval card", sub="You check the values and press Approve", tip=[
        "- Every value from the app's own record, never model text.",
        "- A tick for a value from a document or tool result, an amount worked out or found nowhere, or an outside "
        "assistant's address that isn't a contact.",
        "- Only in pasted text: a warning instead of a tick.",
    ]),
    WALLET=dict(title="Your wallet", sub="Signs after you confirm in MetaMask", tip=[
        "- Reject in MetaMask → nothing is sent.",
        "- Limit orders: an off-chain EIP-712 signature. Permissions: ERC-7715, for the session key.",
        "- After sending, the transaction is read back and compared with what you approved.",
    ]),
    SESSION=dict(title="Session key", sub="Signs only inside a limit you granted", tip=[
        "- Private key in an owner-only file, never returned or logged.",
        "- Automatic: only to a contact you named, at most 5 an hour, after a countdown you can stop.",
        "- Scheduled: on “Pay now”, or through a claim link it signed earlier, sent from the recipient's own wallet.",
        "- “Delete this key” returns its gas money; the key can no longer use its permissions (they stay on chain "
        "until they expire or you revoke them).",
        "- Its payments go out through the chat server's relay, through Tor when Tor is on.",
    ]),
    WEB=dict(title="Websites + link check", sub="The page you linked, Safe Browsing", tip=[
        "- Safe Browsing gets only the URL and its redirects.",
        "- Links inside a document are never opened.",
    ]),
    NODES=dict(title="Ethereum nodes, Etherscan", sub="Chain data and past transfers", tip=[
        "- Backup node and Helios through Tor when Tor is on, read-only; the session key's payments are sent the same way.",
        "- Etherscan through Tor when Tor is on; the API key stays on the server.",
    ]),
    CHAIN=dict(title="Ethereum & services", sub="Where an approved action happens",
               chips=["Ethereum network", "Uniswap", "CoW Protocol", "MetaMask permissions"], tip=[
        "- Uniswap: quoted on chain, payout always to you.",
        "- CoW Protocol: limit orders, Anvil and Sepolia only.",
        "- MetaMask permissions: enforced by contracts on chain.",
    ]),
)

#: Short labels on the arrows (by arrow name in build.py).
LABELS = dict(
    typed="typed, pasted", files="on attach", links="links in your message", verdict="verdict only",
    text="checked text", docs="document text", off="off topic", local="on this computer", online="online",
    out="placeholders only", zk="or through zkAPI", copy="placeholder copy", still="still placeholders",
    answer="answer", calls="tool calls",
    loop="results, next round (up to 4)", reads="read tools", propose="propose tools", direct="wallet's own node",
    form="no AI: skips the intent layer", approve="Approve (tied to the digest)", sign="signed by your wallet",
    auto="automatic: inside your limit", session="signed by the session key, via the relay",
    mcp="same tools, same checks", mcp_out="everything you type there",
)

TAGS = dict(settings="Settings", judge="Asks the chat's AI model", nosign="Can't sign")
