"""Every word on the component charts, drawn below the main diagram: one chart per part, showing how that part works
inside. `main`: the main-diagram boxes a chart explains; clicking one of them scrolls here. Each chart is a grid (col, row) of boxes and small steps, with groups around some of them and its arrows. No
hover here: everything a viewer needs is printed."""

SECTION = ("Each part, in detail",
           "How each part works inside. Grey stays on your computer, amber leaves it; green passes, amber needs you, "
           "red stops; dark boxes sign.")


def box(key, col, row, title, sub="", points=(), kind="box", **kw):
    """A box: heading, line, chips, numbered steps and points. kind: box, check, shield, signer, outside."""
    return dict(key=key, col=col, row=row, title=title, sub=sub, points=list(points), kind=kind, **kw)


def step(key, col, row, title, sub="", kind="step", **kw):
    """A small rounded step: a title and a short note. kind: step, test (a check), decide, ask, pass_ (green),
    flag (amber), stop (red), link (another part), example (sample text), out (outside your computer)."""
    return dict(key=key, col=col, row=row, title=title, sub=sub, kind=kind, **kw)


def group(key, title, col, row, cs=1, rs=1, sub="", kind=""):
    """A dashed area around cells, with its own heading; kind "check" for the green one."""
    return dict(key=key, title=title, col=col, row=row, cs=cs, rs=rs, sub=sub, kind=kind)


def A(src, dst, kind="local", label=None, mode="h", both=False, **kw):
    """An arrow: see chart_arrow in build.py for the modes."""
    return dict(src=src, dst=dst, kind=kind, label=label, mode=mode, both=both, **kw)


CHARTS = [
    dict(n=1, main=["READER", "FILE", "LINK", "SHARED"], title="Document reader", line="Only what a person can see reaches the AI. The page never gets the text.",
         cols=[250, 430, 400, 430, 470, 560, 470], gap=150, groups=[
        group("D_ISO", "Isolated", 2, 0, cs=2, sub="no network"),
        group("D_WASM", "WebAssembly sandbox", 3, 2, cs=2),
        group("D_SHARED", "Shared safety checks", 5, 0, rs=4, kind="check"),
    ], nodes=[
        step("D_FILE", 0, 0, "PDF or picture", kind="link", rs=2),
        step("D_SIZE", 1, 0, "Type and size", "type read from the first bytes; max 10 MB, 20 pages", kind="test", rs=2),
        step("D_DRAW", 2, 0, "Draw each page", "pdfium, 200 dpi"),
        step("D_TEXT", 3, 0, "Text layer", "what the file says"),
        step("D_OCR", 3, 1, "OCR", "in a WebAssembly sandbox: what a person sees, contrast and size of each word"),
        step("D_CMP", 4, 0, "Compare the two", "text with no ink under it is hidden; a changed address or amount → FLAG",
             kind="test", rs=2),
        step("D_LINK", 0, 2, "Link you typed", kind="link"),
        step("D_LCHK", 1, 2, "Link checks", "scam list; Safe Browsing (with a key) → REJECT; look-alike or shortener → FLAG",
             kind="test"),
        step("D_FETCH", 2, 2, "Fetch one page", "through Tor when Tor is on; at most 3 redirects; private addresses refused"),
        step("D_PARSE", 3, 2, "Read the HTML", "no scripts run; an empty JavaScript page is printed to PDF and read as a file"),
        step("D_KEEP", 4, 2, "Keep what is visible", "comments, display:none, tiny or white text dropped"),
        step("D_NEVER", 1, 3, "Never fetched", kind="stop"),
        step("D_WEB", 2, 3, "Website", "the page you linked", kind="out"),
        step("D_RULES", 5, 0, "Rule checks", "hidden payment details or orders to the AI → REJECT; links inside are "
             "checked, never opened", kind="test"),
        step("D_INJ", 5, 1, "Injection model", "on this computer, 6-bit; only if nothing was rejected; can only FLAG",
             kind="test"),
        step("D_VAL", 5, 2, "Payment values", "found by code, never a model"),
        step("D_SEC", 5, 3, "Secrets", "seed phrase, private key, API key → REJECT; drops everything", kind="test"),
        step("D_PASS", 6, 0, "PASS", "visible text saved for the chat", kind="pass_"),
        step("D_FLAG", 6, 1, "FLAG", "text saved, locked until “Continue anyway”", kind="flag"),
        step("D_REJ", 6, 2, "REJECT", "no text kept, only the reasons", kind="stop"),
        step("D_PAGE", 6, 3, "The page", "gets only the verdict and reasons", kind="link"),
    ], arrows=[
        A("D_FILE", "D_SIZE"),
        A("D_SIZE", "D_DRAW", mode="hh", label="PDF", seg=2),
        A("D_SIZE", "D_OCR", mode="hh", label="picture", seg=2),
        A("D_DRAW", "D_TEXT"),
        A("D_DRAW", "D_OCR", mode="hh"),
        A("D_TEXT", "D_CMP", mode="hh"),
        A("D_OCR", "D_CMP", mode="hh"),
        A("D_CMP", "D_SHARED"),
        A("D_LINK", "D_LCHK"),
        A("D_LCHK", "D_NEVER", "stop", mode="v", label="scam or unsafe"),
        A("D_LCHK", "D_FETCH"),
        A("D_FETCH", "D_WEB", "leave", mode="v", both=True),
        A("D_FETCH", "D_PARSE"),
        A("D_PARSE", "D_KEEP"),
        A("D_KEEP", "D_SHARED"),
        A("D_RULES", "D_INJ", mode="v"),
        A("D_INJ", "D_VAL", mode="v"),
        A("D_VAL", "D_SEC", mode="v"),
        A("D_SHARED", "D_PASS"),
        A("D_SHARED", "D_FLAG"),
        A("D_SHARED", "D_REJ", "stop"),
        A("D_SHARED", "D_PAGE"),
    ]),

    dict(n=2, main=["PRIV", "RESTORE"], title="Privacy layer",
         line="A local model reads your message as written. An online model only ever gets placeholders.",
         cols=[260, 330, 460, 380, 520, 420, 440], gap=150, rgap=50, groups=[
        group("P_FIND", "Five finders", 2, 1, rs=5, kind="check"),
    ], nodes=[
        step("P_MSG", 0, 0, "Your message", kind="link"),
        step("P_PICK", 1, 0, "Which model?", kind="decide"),
        step("P_LOCAL", 2, 0, "Local model", "reads your message as written; nothing leaves", kind="pass_"),
        step("P_ENS", 2, 1, "1  ENS names"),
        step("P_ADDR", 2, 2, "2  Wallet addresses"),
        step("P_CON", 2, 3, "3  Saved contacts", "small typos allowed"),
        step("P_PRIV", 2, 4, "4  Private words", "your list in Settings"),
        step("P_TAG", 2, 5, "5  Span tagger", "a small local model: people, reasons, amounts, times, emails, phone numbers"),
        step("P_MERGE", 3, 1, "Combine", "where two finders mark the same words, the lower number wins", rs=5),
        step("P_KEEP", 4, 1, "Kept as a placeholder", "names, ENS names, addresses, amounts, times → <CONTACT_1>, <AMT_1>; "
             "swapped back later", kind="test", rs=2),
        step("P_HIDE", 4, 4, "Hidden for good", "reasons, phone numbers, private words → [REASON], [PHONE_NUMBER], "
             "[PRIVATE]; the AI never needs them", kind="test", rs=2),
        step("P_ASK", 5, 1, "Unclear contact name?", kind="decide", rs=5),
        step("P_YOU", 5, 0, "Asks you first", "“Yes, my contact …” / “No, something else”; nothing is sent", kind="ask"),
        step("P_AI", 6, 1, "Online AI model", "through Tor when Tor is on; reads only placeholders, in your messages and tool results",
             kind="out", rs=5),
        step("P_PAGE", 3, 6, "To the page", kind="link"),
        step("P_AGAIN", 4, 6, "Checked again", "tool calls and reply, now with the real values", kind="test"),
        step("P_BACK", 5, 6, "Real values back", "placeholders swapped for your values, on this computer", kind="test"),
        step("P_OUT", 6, 6, "Output guardrails", "check the answer while it still has placeholders", kind="test"),
        step("P_EX1", 1, 7, "pay rahul 0.05 eth for dinner at 8pm", "what you type", kind="example", cs=2),
        step("P_EX2", 3, 7, "pay <CONTACT_1> <AMT_1> eth for [REASON] at <TIME_1>", "what the online model reads",
             kind="example", cs=2),
    ], arrows=[
        A("P_MSG", "P_PICK"),
        A("P_PICK", "P_LOCAL", label="local"),
        *[A("P_PICK", k, mode="vh", label="online" if k == "P_ENS" else None, seg=0)
          for k in ("P_ENS", "P_ADDR", "P_CON", "P_PRIV", "P_TAG")],
        *[A(k, "P_MERGE", mode="hh") for k in ("P_ENS", "P_ADDR", "P_CON", "P_PRIV", "P_TAG")],
        A("P_MERGE", "P_KEEP", mode="hh"),
        A("P_MERGE", "P_HIDE", mode="hh"),
        A("P_KEEP", "P_ASK", mode="hh"),
        A("P_HIDE", "P_ASK", mode="hh"),
        A("P_ASK", "P_YOU", mode="v", label="yes"),
        A("P_ASK", "P_AI", "leave", both=True, label="no"),
        A("P_AI", "P_OUT", mode="v", label="its answer"),
        A("P_OUT", "P_BACK"),
        A("P_BACK", "P_AGAIN"),
        A("P_AGAIN", "P_PAGE"),
        A("P_EX1", "P_EX2"),
    ]),

    dict(n=3, main=["IN_GUARD", "TOPIC", "REFUSED", "OUT_GUARD"], title="Guardrails and classifier models",
         line="Checks before and after every model call. They run on this computer, whatever model you pick.",
         cols=[260, 400, 400, 400, 400, 400, 400, 420], gap=90, groups=[
        group("G_IN", "Input guardrails", 1, 0, cs=5,
              sub="each reads a cleaned copy; the first block wins; a check that crashes counts as a block", kind="check"),
        group("G_OUT", "Output guardrails", 1, 2, cs=6, sub="a blocked step's tool calls and cards are withdrawn",
              kind="check"),
    ], nodes=[
        step("G_MSG", 0, 0, "Your message", "and tool results", kind="link"),
        step("G_S1", 1, 0, "Secrets", "seed phrases, private keys, API keys", kind="test"),
        step("G_S2", 2, 0, "Injection", "known injection phrases in tool results", kind="test"),
        step("G_S3", 3, 0, "Jailbreak", "9 pattern families, also in base64 or hex; “ignore previous instructions” in 6 more languages", kind="test"),
        step("G_S4", 4, 0, "Internals", "questions about the app's tools, code or prompts", kind="test"),
        step("G_S5", 5, 0, "Topic classifier", "local model on your real words; off topic at 0.7; can't load → refused",
             kind="test"),
        step("G_MODEL", 7, 0, "The model", kind="link"),
        step("G_BLOCK", 2, 1, "Blocked", "“This request was blocked by a safety check.” 10 blocks end the chat",
             kind="stop", cs=2),
        step("G_OFF", 5, 1, "Refused: off topic", "a fixed reply; no model asked", kind="stop"),
        step("G_ANS", 0, 2, "The model's answer", kind="link"),
        step("G_O1", 1, 2, "Secrets", "keys or seed phrases", kind="test"),
        step("G_O2", 2, 2, "Injection", "known injection phrases in this turn's tool results", kind="test"),
        step("G_O3", 3, 2, "Tool calls", "listed tools, valid arguments; at most 10 calls, 5 proposals", kind="test"),
        step("G_O4", 4, 2, "Reply", "prompt leak, a request for a key, an address nobody wrote, an unsafe link",
             kind="test"),
        step("G_O5", 5, 2, "Internals", "3 or more of the app's tool names", kind="test"),
        step("G_O6", 6, 2, "Code", "no program code in an answer", kind="test"),
        step("G_BACK", 7, 2, "Online model only", "real values put back, then tool calls and reply checked again"),
        step("G_BLOCK2", 3, 3, "Blocked", "no answer; its cards withdrawn", kind="stop", cs=2),
        box("G_MODELS", 0, 4, "Classifier models on this computer", cs=4, points=[
            "Topic classifier: from multilingual-e5-small, 8-bit (above)",
            "Span tagger: from pii-large, 8-bit (privacy layer)",
            "Injection model: from ettin-encoder-32m, 6-bit (document reader)",
            "None of them is the chat model, so a jailbroken model can't switch them off",
        ]),
    ], arrows=[
        A("G_MSG", "G_IN"),
        A("G_S1", "G_S2"),
        A("G_S2", "G_S3"),
        A("G_S3", "G_S4"),
        A("G_S4", "G_S5"),
        A("G_IN", "G_MODEL"),
        A("G_IN", "G_BLOCK", "stop", mode="v", dx=0.5),
        A("G_S5", "G_OFF", "stop", mode="v"),
        A("G_ANS", "G_OUT"),
        A("G_O1", "G_O2"),
        A("G_O2", "G_O3"),
        A("G_O3", "G_O4"),
        A("G_O4", "G_O5"),
        A("G_O5", "G_O6"),
        A("G_OUT", "G_BACK"),
        A("G_OUT", "G_BLOCK2", "stop", mode="v", dx=0.5),
        A("G_BACK", "G_BLOCK2", "stop", mode="vh"),
    ]),

    dict(n=4, main=["PROMPT", "LOCAL", "ONLINE", "TOOLS"], title="Tool calls and model runs",
         line="First the skills a message needs are picked; then the model proposes and the page runs every tool.",
         cols=[240, 500, 300, 380, 380, 460, 380, 520], gap=100, nodes=[
        step("T_LOCAL", 1, 0, "Local model, all skills fit", "no routing call; every skill loaded", kind="example"),
        step("T_LOAD", 6, 0, "load_skill", "or a tool of a skill not loaded: asked again with it, at most 2 more times"),
        step("T_MSG", 0, 1, "Your message", "after the input guardrails (chart 3)", kind="link"),
        step("T_ROUTE", 1, 1, "Routing call", "router.md and one line per skill; reads only your messages and the "
             "assistant's questions, never tool results"),
        step("T_PICK", 2, 1, "Which skills?", kind="decide"),
        box("T_SKILLS", 3, 1, "Chosen skills", cs=2, chips=["transfers", "swaps", "limit orders", "scheduled",
            "group payments", "approvals", "history", "documents", "wallet", "checks", "app help"], points=[
            "Each brings its own tools, plus a few it borrows",
            "Documents and hidden values: added by the app's own tags",
        ]),
        step("T_ANSWER", 5, 1, "Answer call", "instructions.md + security.md + the chosen skills; tool results marked "
             "as untrusted data"),
        step("T_MODEL", 6, 1, "The model", "answers in text, or calls tools"),
        step("T_GUARD", 7, 1, "Output guardrails", "chart 3", kind="test"),
        step("T_NONE", 3, 2, "“none”", "no task skill; an off-topic “refusal” counts the same", kind="ask", w=360, align="l"),
        step("T_NEXT", 6, 2, "Next round", "up to 4 rounds of 10 calls; then one round of proposals and questions only"),
        box("T_RUN", 7, 2, "The page runs each tool", tags=["nosign"], w=440, align="l",
            chips=["20 read", "2 check", "13 propose"],
            points=["No tool can approve, sign or send", "The model gets a short result; cards get the full one"]),
        step("T_PROP", 6, 3, "Proposals → chart 5", kind="link"),
        step("T_END", 7, 3, "Turn ends", "a text answer, or a card or question waiting for you", kind="pass_", w=300, align="r"),
    ], arrows=[
        A("T_MSG", "T_ROUTE"),
        A("T_ROUTE", "T_PICK"),
        A("T_PICK", "T_SKILLS"),
        A("T_PICK", "T_NONE", mode="vh", sx=0.5),
        A("T_SKILLS", "T_ANSWER"),
        A("T_ANSWER", "T_MODEL"),
        A("T_MODEL", "T_LOAD", mode="v"),
        A("T_LOAD", "T_ANSWER", mode="hv"),
        A("T_MODEL", "T_GUARD"),
        A("T_GUARD", "T_RUN", mode="v"),
        A("T_RUN", "T_NEXT", "loop"),
        A("T_NEXT", "T_ANSWER", "loop", mode="hv", label="results"),
        A("T_RUN", "T_PROP", mode="vh", sx=0.12),
        A("T_RUN", "T_END", mode="v", sx=0.75),
        A("T_GUARD", "T_END", mode="v", sx=0.93),
    ]),

    dict(n=5, main=["PROP", "INTENT", "SAFETY"], title="Proposal checks",
         line="A card only when code traces every value to you and the intent judge agrees.",
         cols=[400, 480, 520, 330, 440, 600, 460], gap=110, groups=[
        group("C_ORIGIN", "Where each value came from", 2, 0, cs=2, rs=5, kind="check"),
    ], nodes=[
        step("C_IN", 0, 0, "propose_* call", "strict schema: an extra field like “approved” is refused", kind="test", rs=4),
        step("C_PAUSED", 0, 4, "Paused", "after 3 blocked cards in 10 minutes, until you resume", kind="stop"),
        box("C_AMT", 1, 0, "Amounts, by code", rs=5, points=[
            "“$10”: Chainlink's ETH price, read on chain",
            "“half of”, “15%”: a formula code works out",
            "“all my ETH”: balance read, fee kept back; no tick",
            "“0,055”: unclear, so it asks you",
        ]),
        step("C_S1", 2, 0, "Typed by you, or a contact you named"),
        step("C_O1", 3, 0, "OK", kind="pass_"),
        step("C_S2", 2, 1, "A document, tool result, ENS name or worked-out amount"),
        step("C_O2", 3, 1, "Tick on the card", kind="flag"),
        step("C_S3", 2, 2, "Only in pasted text"),
        step("C_O3", 3, 2, "Warning, no tick", kind="flag"),
        step("C_S4", 2, 3, "Amount found nowhere"),
        step("C_O4", 3, 3, "Tick; the judge must find it", kind="flag"),
        step("C_S5", 2, 4, "Recipient found nowhere"),
        step("C_O5", 3, 4, "Refused", kind="stop"),
        step("C_JUDGE", 4, 0, "Intent judge", "your chat model reads only your messages; code decides from its fixed "
             "answers", kind="test", rs=3),
        step("C_ASK", 4, 3, "“Send …” / “Don't send it”", "not a clear yes: no card", kind="ask"),
        box("C_SAFE", 5, 0, "Safety checks", kind="check", tags=["settings"], rs=3, points=[
            "Look-alike or wrong contact address: fails",
            "1 ETH limit, token caps, daily and weekly budgets",
            "Balance + fee; test run; reads from two nodes",
            "Swaps: 0.5% slippage; pool within 2% of its 30-minute average",
        ]),
        step("C_BLOCKED", 5, 3, "Blocked card", "says what to change", kind="stop", rs=2, w=380, align="r"),
        box("C_CARD", 6, 0, "Card", rs=3, points=[
            "Values from the app, never model text",
            "A SHA-256 digest of the transaction it will send",
            "Ticks first; lives 5 minutes",
        ]),
        step("C_SIGN", 6, 3, "To signing → chart 6", kind="link", rs=2),
        step("C_FORM", 4, 4, "Send form, MCP", "skip the judge", kind="link", w=300, align="r"),
    ], arrows=[
        A("C_IN", "C_PAUSED", "stop", mode="v"),
        A("C_IN", "C_AMT"),
        A("C_AMT", "C_ORIGIN"),
        A("C_S1", "C_O1"),
        A("C_S2", "C_O2"),
        A("C_S3", "C_O3"),
        A("C_S4", "C_O4"),
        A("C_S5", "C_O5", "stop"),
        A("C_ORIGIN", "C_JUDGE"),
        A("C_JUDGE", "C_ASK", mode="v", sx=0.3),
        A("C_JUDGE", "C_SAFE", label="yes"),
        A("C_FORM", "C_SAFE", mode="hv", dx=0.15),
        A("C_SAFE", "C_BLOCKED", "stop", mode="v", sx=0.7),
        A("C_SAFE", "C_CARD"),
        A("C_CARD", "C_SIGN", mode="v"),
    ]),

    dict(n=6, main=["SIGN", "CARD", "WALLET", "SESSION"], title="Signing controls and permissions",
         line="Only two keys can sign. Every limit is yours to set and to take back.",
         cols=[540, 560, 600, 560, 560, 520], gap=150, groups=[
        group("S_WHO", "Who can sign", 0, 0, cs=4),
        group("S_EVERY", "Every approval", 0, 1, cs=5, rs=2),
        group("S_AUTO", "Automatic payment", 2, 3, cs=3, rs=2, sub="off by default; on in Settings"),
        group("S_BACK", "Take it back", 0, 5, cs=3, sub="each needs your MetaMask confirmation; a shared scheduled ticket is cancelled by the app's key"),
    ], nodes=[
        box("S_WALLET", 0, 0, "Your wallet", kind="signer", points=[
            "Every transfer, swap, order and permission",
            "Only after MetaMask's own screen; a card first for anything the AI proposes",
        ]),
        box("S_SKEY", 1, 0, "Session key", kind="signer", points=[
            "Automatic payments, scheduled tickets and claim links; cancels its own tickets",
            "Only inside a permission you signed",
        ]),
        box("S_CLAIM", 2, 0, "Claim-link holder", points=[
            "Collects a due payment for the named recipient",
            "Pays the fee from their own wallet",
        ]),
        box("S_NONE", 3, 0, "Can't sign from your account", points=[
            "The AI model and its 35 tools",
            "The MCP server and the document reader",
            "No ETHPS team server exists",
        ]),
        step("S_CARD", 0, 1, "Approval card", "tick every flagged value; “Approve and open MetaMask”"),
        step("S_LAST", 1, 1, "Last checks", "same digest; every check again on fresh chain state; budget reserved",
             kind="test"),
        box("S_MM", 2, 1, "MetaMask", kind="signer", points=["Its own confirmation screen", "Reject → nothing is sent"]),
        step("S_CHAIN", 3, 1, "Ethereum", "sent through MetaMask's node", kind="out"),
        step("S_READ", 4, 1, "Read it back", "compared with what you approved; receipt confirmed on two nodes", kind="test"),
        step("S_STOP", 1, 2, "Stopped before sending", kind="stop"),
        step("S_GRANT", 0, 3, "You grant a permission", "in MetaMask (ERC-7715): amount per period, recipient, end "
             "date; needs the smart account upgrade"),
        box("S_KEY", 1, 3, "Session key", kind="signer", points=[
            "Made and kept by the chat server",
            "Owner-only file; never in the browser",
        ]),
        step("S_COUNT", 2, 3, "10 s countdown", "“Don't send” stops it"),
        step("S_RULES", 3, 3, "Rules", "every check again, then: named contact, typed amount, no document or paste in the chat, 5 an hour",
             kind="test"),
        step("S_SIM", 4, 3, "Test run", "refused → a normal card instead", kind="test"),
        step("S_CONTRACT", 5, 3, "MetaMask's contracts", "through Tor when Tor is on; refuse anything outside the permission", kind="out"),
        box("S_SCHED", 1, 4, "Scheduled payment", points=[
            "“Pay now”, or a claim link",
            "Only to the named recipient, only what is due",
        ]),
        step("S_CANCEL", 2, 4, "Cancelled", kind="stop"),
        step("S_MANUAL", 3, 4, "A normal card instead", kind="ask"),
        step("S_REVP", 0, 5, "Revoke a permission", "disableDelegation on chain"),
        step("S_REVA", 1, 5, "Revoke an approval", "approve(spender, 0)"),
        step("S_LOCK", 2, 5, "Lock everything", "all approvals to 0, permissions off, optional backup address; 10 calls "
             "a press"),
    ], arrows=[
        A("S_CARD", "S_LAST"),
        A("S_LAST", "S_STOP", "stop", mode="v"),
        A("S_LAST", "S_MM"),
        A("S_MM", "S_CHAIN", "leave"),
        A("S_CHAIN", "S_READ"),
        A("S_GRANT", "S_KEY"),
        A("S_KEY", "S_AUTO"),
        A("S_COUNT", "S_RULES"),
        A("S_RULES", "S_SIM"),
        A("S_AUTO", "S_CONTRACT", "leave"),
        A("S_COUNT", "S_CANCEL", "stop", mode="v"),
        A("S_RULES", "S_MANUAL", mode="v"),
        A("S_SIM", "S_MANUAL", mode="vh"),
        A("S_GRANT", "S_SCHED", mode="vh", sx=0.5),
    ]),

    dict(n=7, main=["MCP", "MCP_OUT"], title="Outside assistants (MCP)",
         line="Claude Code, Codex and Claude Desktop reach the wallet only through the page and its checks.",
         cols=[700, 700, 700, 700], gap=300, nodes=[
        box("M_ASSIST", 0, 0, "Claude Code, Codex, Claude Desktop", "outside assistants", points=[
            "Call ETHPS tools over MCP",
        ]),
        step("M_CHECK", 1, 0, "Installed copy check", "once, when the server starts: a read-only copy, sha256 of every file", kind="test"),
        step("M_SERVER", 2, 0, "MCP server", "no wallet logic, no wallet data; also starts the chat server", tags=["nosign"]),
        step("M_BRIDGE", 3, 0, "Bridge on 127.0.0.1", "new token each start; Host and Origin checked; newest tab wins",
             kind="test"),
        step("M_CO", 0, 1, "Its own company", "sees all you type there; ETHPS's privacy layer and Tor don't cover it",
             kind="out"),
        step("M_STOP", 1, 1, "Stopped", "a file changed; ./ethps install restores it", kind="stop"),
        step("M_TOOLS", 2, 1, "Tools offered", "the chat's tools minus read_document, revoke_proposal, ethps_note, "
             "ask_clarification; plus wait_for_result", kind="example"),
        step("M_PAGE", 0, 2, "Wallet page tab", "port 5180; the same tool runner and checks"),
        step("M_RULES", 1, 2, "MCP intent rules", "a contact (by name or ENS): OK; another address: tick; the amount: "
             "no tick; no judge", kind="test"),
        step("M_CARD", 2, 2, "Card, then MetaMask", "you approve in the page and in your wallet"),
        step("M_WAIT", 3, 2, "wait_for_result", "reports the payment's status, up to 50 s"),
    ], arrows=[
        A("M_ASSIST", "M_CO", "leave", mode="v", both=True),
        A("M_ASSIST", "M_CHECK", label="starts the server"),
        A("M_CHECK", "M_STOP", "stop", mode="v"),
        A("M_CHECK", "M_SERVER"),
        A("M_SERVER", "M_BRIDGE"),
        A("M_BRIDGE", "M_PAGE", mode="u", both=True, label="long poll", seg=1),
        A("M_PAGE", "M_RULES"),
        A("M_RULES", "M_CARD"),
        A("M_CARD", "M_WAIT"),
    ]),
]
