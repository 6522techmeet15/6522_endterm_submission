"""Draws the architecture diagram from content.py. Run: python build.py [out.svg]"""
import sys
from pathlib import Path

import charts as CH
import content as K
from svgkit import C, Svg, width, wrap

W = 4040
M = 100  # page margin
TITLE, SUB, LABEL = 40, 28, 26  # font sizes: block heading, block line, arrow label
PAD = 32
LOCAL_R, OUT_L = 3060, 3110  # right edge of "on your computer", left edge of "outside"
OX, OW = 3400, 500  # the outside column
SX, SW = 330, 620  # the main column
GW = 1630  # the boxes both model routes pass through
LANE_R = 1480  # the online route through them; the local route runs at the main column's middle
SESSION_LANE = 3020  # the session key's payments, up to Tor
LANE_FORM, LANE_LOOP = 160, 240  # the two lanes on the left
TOR_LANE = 2990  # the link reader's way down to Tor
OUT_LANE = 3350  # from Tor to the services above and below it

EDGE = dict(  # stroke, width, dash per kind of arrow
    local=(C["ink2"], 3, None), leave=(C["amber"], 4, None), loop=(C["ink3"], 3, "12 10"), stop=(C["coral"], 3.5, None),
)
CHECKS = {"MSG_CHECK", "SHARED", "IN_GUARD", "TOPIC", "OUT_GUARD", "RESTORE", "INTENT", "SAFETY"}  # jade bar: they check or block
SHIELDS = {"PRIV", "TOR", "RESTORE"}  # jade tint: they protect what leaves
OUTSIDE = {"AI_OUT", "MCP_OUT", "WEB", "NODES", "CHAIN"}
SIGNERS = {"WALLET", "SESSION"}  # dark, like the app's main button: the only two keys that can sign
CONTAINERS = ("YOU", "READER", "PROP", "SIGN")

DEFS = """
<filter id="lift" x="-5%" y="-10%" width="110%" height="130%">
  <feDropShadow dx="0" dy="1" stdDeviation="1" flood-color="#0f1d19" flood-opacity="0.08"/>
  <feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#0f1d19" flood-opacity="0.07"/>
</filter>
<filter id="float" x="-10%" y="-10%" width="120%" height="130%">
  <feDropShadow dx="0" dy="1" stdDeviation="1" flood-color="#0f1d19" flood-opacity="0.05"/>
  <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#0f1d19" flood-opacity="0.14"/>
</filter>
<filter id="blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="60"/></filter>
<linearGradient id="mark" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#49d1ad"/><stop offset="1" stop-color="#3b82c4"/></linearGradient>
""" + "".join(
    f'<marker id="m-{k}" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="20" markerHeight="20" markerUnits="userSpaceOnUse" '
    f'orient="auto-start-reverse"><path d="M1,1.5 L11,6 L1,10.5 Z" fill="{v[0]}"/></marker>' for k, v in EDGE.items())


class Box:
    def __init__(self, key, x, y, w, h):
        self.key, self.x, self.y, self.w, self.h = key, x, y, w, h

    r = property(lambda s: s.x + s.w)
    b = property(lambda s: s.y + s.h)
    cx = property(lambda s: s.x + s.w / 2)
    cy = property(lambda s: s.y + s.h / 2)

    def top(self, x=None):
        return (self.cx if x is None else x, self.y)

    def bot(self, x=None):
        return (self.cx if x is None else x, self.b)

    def left(self, y=None):
        return (self.x, self.cy if y is None else y)

    def right(self, y=None):
        return (self.r, self.cy if y is None else y)


# ── measuring ──────────────────────────────────────────────────────────────────
def head_h(key, w):
    """Height of a block's heading and line, padding included."""
    b = K.B[key]
    h = PAD + len(wrap(b["title"], w - 2 * PAD, TITLE, "display", 700)) * TITLE * 1.15
    if b["sub"]:
        h += 8 + len(wrap(b["sub"], w - 2 * PAD, SUB)) * SUB * 1.38
    return h + PAD - 4


def chip_w(text, size=24):
    return width(text, size, weight=500) + 40


# ── drawing ────────────────────────────────────────────────────────────────────
def face(s, box, w=None):
    """Heading and line, from the box's top-left; returns the y under them."""
    b = K.B[box.key]
    w = w or box.w
    dark = box.key in SIGNERS
    y = box.y + PAD - 4
    for line in wrap(b["title"], w - 2 * PAD, TITLE, "display", 700):
        s.text(box.x + PAD, y + TITLE * 0.92, line, TITLE, face="display", weight=700, fill=C["on_action"] if dark else C["ink"], ls="-0.01em")
        y += TITLE * 1.15
    if b["sub"]:
        y += 8
        for line in wrap(b["sub"], w - 2 * PAD, SUB):
            s.text(box.x + PAD, y + SUB * 1.0, line, SUB, fill="rgba(242,247,244,0.78)" if dark else C["ink2"])
            y += SUB * 1.38
    return y


def shadowed(s, box, r, fill, stroke, sw):
    """Shadow and outline on separate shapes: hover restyles only the unfiltered outline, which browsers repaint cleanly."""
    s.rect(box.x, box.y, box.w, box.h, r, fill=fill, extra=' filter="url(#lift)"')
    s.rect(box.x, box.y, box.w, box.h, r, fill="none", extra=f' stroke="{stroke}" stroke-width="{sw}" class="fr"')


def frame(s, box, r=24):
    k = box.key
    if k in SIGNERS:
        fill, stroke = C["ink"], C["ink"]
    elif k in OUTSIDE:
        fill, stroke = "#fbf6ec", "rgba(168,105,10,0.35)"
    elif k in SHIELDS:
        fill, stroke = "#e9f3ef", "rgba(12,132,102,0.45)"
    else:
        fill, stroke = C["sheet"], "rgba(15,29,25,0.10)"
    shadowed(s, box, r, fill, stroke, 2)
    if k in CHECKS:
        s.add(f'<path d="M{box.x + 3},{box.y + r} v{box.h - 2 * r}" stroke="{C["jade"]}" stroke-width="6" stroke-linecap="round"/>')


#: Main-diagram boxes that a component chart explains: a click on one scrolls to its chart.
ZOOM = {k: ch["n"] for ch in CH.CHARTS for k in ch.get("main", [])}


def hot(s, key):
    s.add(f'<g id="b-{key}" class="hot">' + (f'<a href="#chart-{ZOOM[key]}">' if key in ZOOM else ""))


def end_hot(s, key):
    s.add(("</a>" if key in ZOOM else "") + "</g>")


def block(s, box):
    hot(s, box.key)
    frame(s, box)
    face(s, box)
    end_hot(s, box.key)


def container(s, box):
    """A labelled area around other blocks; only its own frame and heading open its details."""
    hot(s, box.key)
    line = ' stroke="#0f1d19" stroke-width="3"' if box.key == "SIGN" else ' stroke="rgba(15,29,25,0.10)" stroke-width="2"'
    s.rect(box.x, box.y, box.w, box.h, 36, fill="rgba(15,29,25,0.035)", extra=line + ' class="fr"')
    face(s, box, w=1200)
    end_hot(s, box.key)


def chip_rows(items, w, size=24):
    """Chips split into rows that fit width w."""
    rows, x = [[]], 0
    for t in items:
        cw = chip_w(t, size)
        if rows[-1] and x + cw > w:
            rows.append([])
            x = 0
        rows[-1].append(t)
        x += cw + 12
    return rows


def chip(s, x, y, text, size=24, fill=C["well"], color=C["ink"]):
    w = chip_w(text, size)
    s.rect(x, y, w, size * 2.3, size * 1.15, fill=fill)
    s.text(x + w / 2, y + size * 1.5, text, size, weight=500, fill=color, anchor="middle")
    return w


def tag(s, box, text, stop=False):
    """A small note on a block's top edge: which choice it uses, or that it can't sign (`stop`)."""
    size = 20
    w = width(text, size, weight=600 if stop else 500) + 32
    x, y = box.r - w - 28, box.y - size
    if stop:
        s.rect(x, y, w, size * 2, size, fill="#f8e3df", extra=f' stroke="{C["coral"]}" stroke-width="1.5"')
    else:
        s.rect(x, y, w, size * 2, size, fill=C["sheet"], extra=f' stroke="{C["ink3"]}" stroke-width="1.5" stroke-dasharray="5 4"')
    s.text(x + w / 2, y + size * 1.36, text, size, weight=600 if stop else 500, fill=C["coral"] if stop else C["ink2"], anchor="middle")


def route(pts, r=20):
    d = f"M{pts[0][0]:.1f},{pts[0][1]:.1f}"
    for i in range(1, len(pts) - 1):
        (x0, y0), (x1, y1), (x2, y2) = pts[i - 1], pts[i], pts[i + 1]
        dx0, dy0 = (x1 > x0) - (x1 < x0), (y1 > y0) - (y1 < y0)
        dx1, dy1 = (x2 > x1) - (x2 < x1), (y2 > y1) - (y2 < y1)
        rr = min(r, (abs(x1 - x0) + abs(y1 - y0)) / 2, (abs(x2 - x1) + abs(y2 - y1)) / 2)
        d += f" L{x1 - dx0 * rr:.1f},{y1 - dy0 * rr:.1f} Q{x1:.1f},{y1:.1f} {x1 + dx1 * rr:.1f},{y1 + dy1 * rr:.1f}"
    return d + f" L{pts[-1][0]:.1f},{pts[-1][1]:.1f}"


LABELS = []  # drawn after the boxes, so nothing covers them


def arrow(s, pts, kind="local", both=False, label=None, seg=0, at=None, halo=False, text=None):
    """An arrow along pts (right angles only). `both`: a request and its answer. The label goes at the middle of
    segment `seg` (above a horizontal one, beside a vertical one), or at `at` = (x, y, anchor). `halo`: a gap in
    any line drawn before it, where it passes over one. `text`: a label written out, not a key of K.LABELS."""
    stroke, sw, dash = EDGE[kind]
    if halo:
        s.path(route(pts), stroke=C["ground"], sw=sw + 14)
    extra = f' marker-end="url(#m-{kind})"' + (f' marker-start="url(#m-{kind})"' if both else "")
    if dash:
        extra += f' stroke-dasharray="{dash}"'
    s.path(route(pts), stroke=stroke, sw=sw, extra=extra)
    if label or text:
        text = text or K.LABELS[label]
        if at is None:
            (x0, y0), (x1, y1) = pts[seg], pts[seg + 1]
            at = ((x0 + x1) / 2, y0 - 18, "middle") if y0 == y1 else (x0 + 18, (y0 + y1) / 2 + 8, "start")
        LABELS.append((text, kind, at))


def draw_labels(s, bg=C["ground"]):
    for text, kind, (x, y, anchor) in LABELS:
        w = width(text, LABEL, weight=500)
        x0 = x - w / 2 if anchor == "middle" else (x - w if anchor == "end" else x)
        s.rect(x0 - 10, y - LABEL - 2, w + 20, LABEL + 14, 8, fill=bg, extra=' opacity="0.92"')
        color = {"leave": C["amber"], "stop": C["coral"]}.get(kind, C["ink2"])
        s.text(x0, y, text, LABEL, weight=500, fill=color)


# ── header ─────────────────────────────────────────────────────────────────────
def header(s):
    # The soft green-blue glow and the logo, as on the wallet page.
    for c, (ox, oy) in zip(("#49d1ad", "#7cc0f2", "#c8ef9a"), ((-0.35, -0.2), (0.3, 0.15), (0.05, 0.3))):
        s.add(f'<ellipse cx="{420 + ox * 520}" cy="{150 + oy * 520}" rx="364" ry="260" fill="{c}" opacity="0.42" filter="url(#blur)"/>')
    s.add(f'<g transform="translate({M},96) scale(2.375)"><path d="M16 2.5 28 9v14L16 29.5 4 23V9Z" fill="url(#mark)"/>'
          '<path d="m10.5 16.2 3.8 3.8 7.4-8" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></g>')
    s.text(M + 96, 152, "ETHPS", 44, face="display", weight=650, fill=C["ink"], ls="-0.02em")
    s.text(M, 290, K.META["title"], 104, face="display", weight=700, fill=C["ink"], ls="-0.02em")
    y = 330
    for line in wrap(K.META["subtitle"], 2350, 30):
        s.text(M, y + 30 * 0.95, line, 30, fill=C["ink2"])
        y += 30 * 1.38
    # legend
    lx, ly = W - M - 1040, 70
    s.rect(lx, ly, W - M - lx, 540, 30, fill=C["sheet"], extra=' stroke="rgba(15,29,25,0.10)" stroke-width="2"')
    y = ly + 78
    for kind, text in K.LEGEND:
        stroke, sw, dash = EDGE[kind]
        d = f' stroke-dasharray="{dash}"' if dash else ""
        s.add(f'<path d="M{lx + 52},{y - 10} H{lx + 192}" stroke="{stroke}" stroke-width="{sw}"{d} marker-end="url(#m-{kind})"/>')
        s.text(lx + 224, y, text, 30, fill=C["ink"])
        y += 64
    tw = width(K.TAGS["settings"], 23, weight=500) + 36
    s.rect(lx + 52, y - 34, tw, 46, 23, fill=C["sheet"], extra=f' stroke="{C["ink3"]}" stroke-width="1.5" stroke-dasharray="5 4"')
    s.text(lx + 52 + tw / 2, y - 3, K.TAGS["settings"], 23, weight=500, fill=C["ink2"], anchor="middle")
    s.text(lx + 224, y, K.LEGEND_TAG, 30, fill=C["ink"])
    y += 64
    s.rect(lx + 52, y - 34, 140, 46, 14, fill=C["ink"])
    s.text(lx + 224, y, K.LEGEND_SIGNER, 30, fill=C["ink"])
    s.text(lx + 52, y + 84, K.HOVER_HINT, 32, weight=600, fill=C["jade"])


# ── the diagram ────────────────────────────────────────────────────────────────
def layout(top):
    """Every box, top to bottom. Rows follow one chat turn."""
    bx = {}

    def add(key, x, y, w, h=None):
        bx[key] = Box(key, x, y, w, h if h is not None else head_h(key, w))
        return bx[key]

    # You
    you = add("YOU", 200, top, 2700, 0)
    row = top + 96
    form, setting = add("FORM", 240, row, 500), add("SET", 780, row, 540)
    inp = add("IN", 1360, row, 1500, head_h("IN", 1500) + 78)
    form.h = setting.h = inp.h
    you.h = inp.b + 40 - top

    # Checking what comes in
    rd = add("READER", 1140, you.b + 150, 1760, 0)
    y = rd.y + 128
    add("FILE", 1180, y, 800)
    add("LINK", 2040, y, 820)
    bx["FILE"].h = bx["LINK"].h = max(bx["FILE"].h, bx["LINK"].h)
    sh = add("SHARED", 1180, bx["LINK"].b + 70, 1680)
    sh.h += 86
    rd.h = sh.b + 40 - rd.y
    add("MSG_CHECK", SX, y, SW)
    msg = add("MSG", SX, 0, SW)
    msg.y = sh.cy - msg.h / 2

    # Building the request
    y = rd.b + 140
    add("HIST", 1100, y, 560)
    add("STORE", 1880, y, 600)
    bx["HIST"].h = bx["STORE"].h = max(bx["HIST"].h, bx["STORE"].h)
    req = add("REQ", SX, bx["HIST"].b + 150, SW)

    # The model is picked first; an online one gets the privacy layer's copy before any check
    pk = add("PICK", SX + SW / 2 - 190, req.b + 110, 380, 92)
    pv = add("PRIV", LANE_R - 480, pk.b + 150, 960)
    pv.h += 162
    ig = add("IN_GUARD", SX, pv.b + 130, GW)
    ig.h += 76
    tp = add("TOPIC", SX + 36, ig.b, GW - 72)
    ig.h += tp.h + 36
    add("REFUSED", ig.r + 150, tp.cy - 30, 220, 60)
    pr = add("PROMPT", SX, ig.b + 120, GW)

    # The two model routes
    y = pr.b + 150
    lo = add("LOCAL", SX, y, SW)
    on = add("ONLINE", LANE_R - 300, y, 600)
    zk = add("ZK", 2290, 0, 500)
    lo.h = on.h = max(lo.h, on.h, zk.h)
    zk.y = on.y - 80

    # After the model: the output guardrails, then (online only) the real values back
    og = add("OUT_GUARD", SX, on.b + 150, GW)
    rs = add("RESTORE", og.r - 36 - 620, og.y + 30, 620)
    og.h = max(head_h("OUT_GUARD", GW) + 76, rs.h + 60)
    add("TOR", 2840, og.y - 10, 460)
    y = og.b + 150
    add("REPLY", SX, y, 540)
    add("TOOLS", 1090, y, 620)
    add("READS", 2420, y, 520)
    for k in ("REPLY", "TOOLS"):
        bx[k].h = bx["READS"].h
    add("MCP", 2420, bx["READS"].b + 150, 520)

    # Making it happen
    pp = add("PROP", 1000, bx["TOOLS"].b + 200, 1260, 0)
    y = pp.y + 150
    add("INTENT", 1040, y, 600)
    add("SAFETY", 1700, y, 520)
    bx["INTENT"].h = bx["SAFETY"].h = max(bx["INTENT"].h, bx["SAFETY"].h)
    pp.h = bx["INTENT"].b + 40 - pp.y
    sf = bx["SAFETY"]
    sg = add("SIGN", 960, pp.b + 150, 1420, 0)
    card = add("CARD", sf.cx + 40 - 290, sg.y + 150, 580)
    se = add("SESSION", card.x, card.b + 150, 580)
    wl = add("WALLET", 1000, se.y, 600)
    wl.h = se.h = max(wl.h, se.h)
    sg.h = wl.b + 130 - sg.y

    # Outside
    tor = bx["TOR"]
    ai = add("AI_OUT", OX, 0, OW)
    ai.y = tor.cy - ai.h / 2
    web = add("WEB", OX, 0, OW)
    web.y = ai.y - 70 - web.h
    nd = add("NODES", OX, 0, OW)
    nd.y = bx["READS"].cy - nd.h / 2
    mo = add("MCP_OUT", OX, 0, OW)
    mo.y = bx["MCP"].cy - mo.h / 2
    ch = add("CHAIN", OX, 0, OW)
    ch.h += len(chip_rows(K.B["CHAIN"]["chips"], OW - 2 * PAD, 22)) * 62 + 24
    ch.y = bx["WALLET"].b + 66 - 90
    return bx


def connections(s, bx):
    g = bx
    you_gap = (g["YOU"].b + g["READER"].y) / 2
    # Input and checking
    inp, fl, lk, mc = g["IN"], g["FILE"], g["LINK"], g["MSG_CHECK"]
    at = input_chips(g)[1]
    arrow(s, [(at["typed"], inp.b), (at["typed"], you_gap), (mc.cx, you_gap), mc.top()], label="typed", seg=1)
    arrow(s, [(at["files"], inp.b), fl.top(at["files"])], label="files", at=(at["files"] + 18, you_gap + 8, "start"))
    arrow(s, [(lk.cx, inp.b), lk.top()], label="links", at=(lk.cx + 18, you_gap + 8, "start"))
    sh = g["SHARED"]
    arrow(s, [fl.bot(at["files"]), (at["files"], sh.y)])
    arrow(s, [lk.bot(), (lk.cx, sh.y)])
    arrow(s, [mc.bot(), g["MSG"].top()])
    arrow(s, [sh.left(g["MSG"].cy), g["MSG"].right()], label="verdict", seg=0)
    st, hi, req = g["STORE"], g["HIST"], g["REQ"]
    arrow(s, [(st.cx, sh.b), st.top()], label="text", seg=0)
    # Building the request
    arrow(s, [g["MSG"].bot(), req.top()])
    arrow(s, [st.left(), hi.right()])
    arrow(s, [hi.bot(), (hi.cx, req.cy - 26), (req.r, req.cy - 26)])
    arrow(s, [st.bot(), (st.cx, req.cy + 26), (req.r, req.cy + 26)], label="docs", seg=1,
          at=((hi.cx + st.cx) / 2, req.cy + 26 - 18, "middle"))
    # Before the model
    ig, tp, pr, pk = g["IN_GUARD"], g["TOPIC"], g["PROMPT"], g["PICK"]
    lo, on, pv, zk, tor, ai, og, rs = (g[k] for k in ("LOCAL", "ONLINE", "PRIV", "ZK", "TOR", "AI_OUT", "OUT_GUARD", "RESTORE"))
    lx = pk.cx  # the local route
    arrow(s, [req.bot(), pk.top()])
    arrow(s, [pk.bot(), ig.top(lx)], label="local", seg=0)
    arrow(s, [pk.right(), (pv.cx, pk.cy), pv.top()], label="online", seg=0)
    arrow(s, [pv.bot(), ig.top(LANE_R)], label="copy", seg=0)
    arrow(s, [tp.right(g["REFUSED"].cy), g["REFUSED"].left()], "stop", label="off", seg=0)
    for x in (lx, LANE_R):
        arrow(s, [(x, ig.b), pr.top(x)])
    arrow(s, [pr.bot(lx), lo.top(lx)])
    arrow(s, [pr.bot(LANE_R), on.top(LANE_R)])
    # The online call: straight through Tor, or through the zkAPI client
    arrow(s, [on.right(on.y + 40), zk.left(on.y + 40)], both=True, label="zk", seg=0)
    y_pt = tor.cy + 44
    arrow(s, [on.right(on.b - 35), (2560, on.b - 35), (2560, y_pt), tor.left(y_pt)], "leave", both=True, label="out", seg=0)
    y_zt = tor.cy - 44
    arrow(s, [zk.bot(zk.r - 80), (zk.r - 80, y_zt), tor.left(y_zt)], "leave", both=True)
    arrow(s, [tor.right(), ai.left(tor.cy)], "leave", both=True)
    arrow(s, [lo.bot(), og.top(lx)])
    on_x = on.x + 60  # onto the guardrails, left of "Real values back", which comes after them
    arrow(s, [on.bot(on_x), og.top(on_x)], label="still", seg=0)
    # The link reader's way out
    web, nd = g["WEB"], g["NODES"]
    arrow(s, [lk.right(), (TOR_LANE, lk.cy), (TOR_LANE, tor.y)], "leave")
    arrow(s, [tor.right(tor.y + 36), (OUT_LANE, tor.y + 36), (OUT_LANE, web.cy), web.left()], "leave", both=True)
    # After the model
    se = g["SESSION"]
    arrow(s, [se.right(), (SESSION_LANE, se.cy), (SESSION_LANE, tor.b)], "leave", label="session", seg=0,
          at=((se.r + SESSION_LANE) / 2, se.cy - 18, "middle"))
    rp, tl, rs, mcp, mo = g["REPLY"], g["TOOLS"], g["READS"], g["MCP"], g["MCP_OUT"]
    arrow(s, [og.bot(rp.cx), rp.top()], label="answer", seg=0)
    arrow(s, [og.bot(tl.cx), tl.top()], label="calls", seg=0)
    arrow(s, [tl.right(tl.y + 52), rs.left(tl.y + 52)], label="reads", seg=0)
    loop_y = tl.b + 64
    arrow(s, [tl.left(), (rp.r + 120, tl.cy), (rp.r + 120, loop_y), (LANE_LOOP, loop_y), (LANE_LOOP, req.cy), req.left()],
          "loop", label="loop", seg=2, at=((rp.r + 120 + LANE_LOOP) / 2 + 60, loop_y - 18, "middle"))
    arrow(s, [(rs.r - 50, rs.y), (rs.r - 50, tor.b)], "leave", both=True)
    arrow(s, [tor.right(tor.b - 36), (OUT_LANE, tor.b - 36), (OUT_LANE, nd.cy - 30), nd.left(nd.cy - 30)], "leave", both=True)
    past_lane = (SESSION_LANE + OX) / 2  # labels to the right of the session key's line, off the crossing
    arrow(s, [rs.right(nd.cy + 34), nd.left(nd.cy + 34)], "leave", both=True, label="direct", halo=True,
          at=(past_lane, nd.cy + 34 - 18, "middle"))
    arrow(s, [mcp.left(), (2330, mcp.cy), (2330, tl.b - 36), tl.right(tl.b - 36)], label="mcp", seg=1,
          at=(2330 - 18, (mcp.cy + tl.b) / 2 + 8, "end"))
    arrow(s, [mcp.right(), mo.left(mcp.cy)], "leave", both=True, label="mcp_out", halo=True,
          at=(past_lane, mcp.cy - 18, "middle"))
    # Proposals and sending
    pp, it, sf, cd, wl, ch = g["PROP"], g["INTENT"], g["SAFETY"], g["CARD"], g["WALLET"], g["CHAIN"]
    arrow(s, [tl.bot(), (tl.cx, pp.y)], label="propose", seg=0)
    arrow(s, [it.right(), sf.left()])
    fm = g["FORM"]
    form_y = pp.b + 64
    arrow(s, [fm.left(), (LANE_FORM, fm.cy), (LANE_FORM, form_y), (sf.x + 50, form_y), (sf.x + 50, sf.b)],
          label="form", seg=2, at=(700, form_y - 18, "middle"))
    arrow(s, [sf.bot(cd.cx), cd.top()])
    arrow(s, [cd.left(), (wl.cx, cd.cy), wl.top()], label="approve", seg=0)
    arrow(s, [cd.bot(), se.top()], label="auto", seg=0)
    low = wl.b + 66
    arrow(s, [wl.bot(), (wl.cx, low), (ch.x, low)], "leave", label="sign", seg=1,
          at=((se.r + ch.x) / 2, low - 18, "middle"))


def draw_boxes(s, bx):
    for k in CONTAINERS:
        container(s, bx[k])
    for k, box in bx.items():
        if k in (*CONTAINERS, "REFUSED", "PICK"):
            continue
        hot(s, k)
        frame(s, box)
        y = face(s, box)
        b = K.B[k]
        if k == "IN":
            draw_input_chips(s, box, bx)
        elif k in ("IN_GUARD", "OUT_GUARD"):
            x = box.x + PAD
            for c in b["chips"]:
                x += chip(s, x, y + 10, c) + 12
            if k == "OUT_GUARD":  # then, online only, the real values come back
                rs = bx["RESTORE"]
                s.add(f'<path d="M{x + 6},{y + 10 + 27.6} H{rs.x - 4}" stroke="{C["ink2"]}" stroke-width="3" marker-end="url(#m-local)"/>')
        elif k == "CHAIN":
            yy = y + 14
            for row in chip_rows(b["chips"], box.w - 2 * PAD, 22):
                x = box.x + PAD
                for c in row:
                    x += chip(s, x, yy, c, 22, "#f3e6cc", C["ink"]) + 12
                yy += 62
        elif k == "SHARED":
            x, yy = box.x + PAD, y + 14
            for i, c in enumerate(b["steps"]):
                w = chip(s, x, yy, f"{i + 1}  {c}", 24, C["jade_soft"], C["jade"])
                if i < 3:
                    s.add(f'<path d="M{x + w + 10},{yy + 28} h26" stroke="{C["jade"]}" stroke-width="3" marker-end="url(#m-local)"/>')
                x += w + 60
        elif k == "PRIV":
            draw_priv(s, box, y)
        end_hot(s, k)
    # the small ones
    rf, pk = bx["REFUSED"], bx["PICK"]
    hot(s, "REFUSED")
    s.rect(rf.x, rf.y, rf.w, rf.h, rf.h / 2, fill=C["coral_soft"], extra=f' stroke="{C["coral"]}" stroke-width="2" class="fr"')
    s.text(rf.cx, rf.cy + 9, K.B["REFUSED"]["title"], 26, weight=600, fill=C["coral"], anchor="middle")
    end_hot(s, "REFUSED")
    hot(s, "PICK")
    shadowed(s, pk, pk.h / 2, C["sheet"], C["ink2"], 2.5)
    s.text(pk.cx, pk.cy + 12, K.B["PICK"]["title"], 34, face="display", weight=700, fill=C["ink"], anchor="middle")
    end_hot(s, "PICK")
    for k in ("PICK", "PRIV", "SAFETY"):
        tag(s, bx[k], K.TAGS["settings"])
    tag(s, bx["INTENT"], K.TAGS["judge"])
    for k in ("TOOLS", "MCP"):
        tag(s, bx[k], K.TAGS["nosign"], stop=True)


def input_chips(bx):
    """Where Your input's chips sit: typed and pasted at the left, files next to them, links over the link reader.
    Returns [(text, x)] and the x of each group's middle, where its arrow starts."""
    box, lk = bx["IN"], bx["LINK"]
    c = K.B["IN"]["chips"]
    out, x = [], box.x + PAD
    for t in c[:4]:
        out.append((t, x))
        x += chip_w(t) + (60 if t == c[1] else 12)
    out.append((c[4], lk.cx - chip_w(c[4]) / 2))
    mid = lambda a, b: (out[a][1] + out[b][1] + chip_w(out[b][0])) / 2
    return out, dict(typed=mid(0, 1), files=mid(2, 3), links=lk.cx)


def draw_input_chips(s, box, bx):
    y = box.b - 30 - 24 * 2.3
    for text, x in input_chips(bx)[0]:
        chip(s, x, y, text)


def draw_priv(s, box, y):
    parts = K.B["PRIV"]["parts"]
    gap = 18
    pw = (box.w - 2 * PAD - 2 * gap) / 3
    yy = y + 16
    for i, (name, what) in enumerate(parts):
        x = box.x + PAD + i * (pw + gap)
        s.rect(x, yy, pw, 104, 16, fill=C["sheet"], extra=' stroke="rgba(12,132,102,0.25)" stroke-width="1.5"')
        s.text(x + 22, yy + 42, name, 27, weight=600, fill=C["ink"])
        s.text(x + 22, yy + 80, what, 23, fill=C["ink2"])
    s.text(box.x + PAD, yy + 104 + 46, K.B["PRIV"]["foot"], 25, weight=500, fill=C["jade"])


def zones(s, bx, bottom):
    t, sub = K.ZONES["local"]
    top = bx["YOU"].y - 120
    s.rect(M - 30, top, LOCAL_R - M + 30, bottom - top, 44, fill="none", extra=' stroke="rgba(15,29,25,0.16)" stroke-width="2.5" stroke-dasharray="14 10"')
    s.text(M + 10, top + 62, t, 34, face="display", weight=700, fill=C["ink2"])
    s.text(M + 10 + width(t, 34, "display", 700) + 24, top + 62, sub, 24, fill=C["ink3"])
    t, sub = K.ZONES["out"]
    otop = bx["WEB"].y - 170
    s.rect(OUT_L, otop, W - M + 30 - OUT_L, bottom - otop, 44, fill=C["amber_soft"], extra=' stroke="rgba(168,105,10,0.30)" stroke-width="2.5" stroke-dasharray="14 10"')
    s.text(OUT_L + 40, otop + 62, t, 34, face="display", weight=700, fill=C["amber"])
    s.text(OUT_L + 40, otop + 102, sub, 22, fill=C["amber"])


# ── details on hover ───────────────────────────────────────────────────────────
DW = 1500  # width of a details card
TIP = 30


def tip_lines(key):
    """(text, indent) per line of a block's details, wrapped to the card."""
    out = []
    for para in K.B[key]["tip"]:
        bullet = para.startswith("- ")
        text = para[2:] if bullet else para
        for i, line in enumerate(wrap(text, DW - 96 - (34 if bullet else 0), TIP)):
            out.append((line, bullet, i == 0))
        out.append(None)  # space between paragraphs
    return out[:-1]


def details(s, box, H):
    lines = tip_lines(box.key)
    h = 150 + sum(TIP * 1.42 if ln else 14 for ln in lines) + 40
    x = min(max(box.x, 40), W - 40 - DW)
    y = box.b + 16 if box.b + 16 + h < H - 20 else box.y - 16 - h
    s.add(f'<g id="h-{box.key}" class="tip">')
    s.rect(x, y, DW, h, 30, fill=C["sheet"], extra=f' stroke="{C["jade"]}" stroke-width="3" filter="url(#float)"')
    s.text(x + 48, y + 84, K.B[box.key]["title"], 42, face="display", weight=700, fill=C["ink"])
    yy = y + 130
    for ln in lines:
        if ln is None:
            yy += 14
            continue
        text, bullet, first = ln
        if bullet and first:
            s.add(f'<circle cx="{x + 58}" cy="{yy + TIP * 0.62}" r="5" fill="{C["jade"]}"/>')
        s.text(x + 48 + (34 if bullet else 0), yy + TIP, text, TIP, fill=C["ink"])
        yy += TIP * 1.42
    s.add("</g>")


def all_details(s, bx, H):
    """Every details card, last in the file so it lies on top. CSS only: no script, no click."""
    s.css += [".hot:hover .fr{stroke:#0c8466;stroke-width:4px;stroke-opacity:1}", ".tip{display:none}",
              ".hot{cursor:default}", ".hot a{cursor:pointer}"]
    for k, box in bx.items():
        details(s, box, H)
        s.css.append(f"#b-{k}:hover~#h-{k}{{display:inline}}")


# ── the component charts, below the main diagram ───────────────────────────────
CX0, CW = M + 60, W - 2 * M - 120  # inside a chart's panel
POINT, STEP_T, STEP_S, SPAD = 26, 28, 24, 22  # a box's point text; a step's title and note; a step's padding
G_TOP, G_SIDE = 96, 44  # room a group takes above and beside its cells
KINDS = dict(check=CHECKS, shield=SHIELDS, outside=OUTSIDE, signer=SIGNERS)
BOXES = ("box", "check", "shield", "signer", "outside")  # heading, line, chips, steps and points
STEPS = dict(  # a small step or outcome: fill, border, title colour, dashed?
    step=(C["sheet"], "rgba(15,29,25,0.28)", C["ink"], False), test=(C["sheet"], C["jade"], C["ink"], False),
    decide=(C["sheet"], C["ink"], C["ink"], False), ask=(C["sheet"], C["ink2"], C["ink"], False),
    pass_=("#e3f1ec", C["jade"], C["jade"], False), flag=("#f8ecd6", C["amber"], C["amber"], False),
    stop=("#f8e3df", C["coral"], C["coral"], False), link=(C["sheet"], C["ink3"], C["ink2"], True),
    example=(C["well"], C["ink3"], C["ink"], True), out=("#fbf6ec", "rgba(168,105,10,0.55)", C["ink"], False),
)


def step_rows(steps, w):
    """Numbered steps split into rows that fit width w: [(label, chip width)]."""
    rows, x = [[]], 0
    for i, t in enumerate(steps):
        label = f"{i + 1}  {t}"
        cw = chip_w(label)
        if rows[-1] and x + cw > w:
            rows.append([])
            x = 0
        rows[-1].append((label, cw))
        x += cw + 60
    return rows


def point_lines(points, w):
    """Each point wrapped to width w: [(line, first line of its point?)]."""
    return [(line, i == 0) for p in points for i, line in enumerate(wrap(p, w - 2 * PAD - 22, POINT))]


def step_lines(n, w):
    return (wrap(n["title"], w - 2 * SPAD, STEP_T, weight=600),
            wrap(n["sub"], w - 2 * SPAD, STEP_S) if n["sub"] else [])


def node_h(n, w):
    if n["kind"] in STEPS:
        title, sub = step_lines(n, w)
        return max(64, 2 * SPAD - 6 + len(title) * STEP_T * 1.22 + (8 + len(sub) * STEP_S * 1.36 if sub else 0))
    h = head_h(n["key"], w)
    if n.get("chips"):
        h += len(chip_rows(n["chips"], w - 2 * PAD)) * 62 + 20
    if n.get("steps"):
        h += len(step_rows(n["steps"], w - 2 * PAD)) * 62 + 20
    if n.get("points"):
        h += len(point_lines(n["points"], w)) * POINT * 1.42 + 14
    return h


def chart_layout(ch, top):
    """Places a chart's nodes and groups on its grid; every node sits in the middle of its cells. Returns the boxes
    (groups included, so arrows can reach a group's edge) and the grid's bottom."""
    cols, nodes, groups = ch["cols"], ch["nodes"], ch.get("groups", [])
    rows = max(n["row"] + n.get("rs", 1) for n in nodes)
    left, right, above, below = ([0] * len(cols), [0] * len(cols), [0] * rows, [0] * rows)
    for g in groups:
        left[g["col"]] = right[g["col"] + g.get("cs", 1) - 1] = G_SIDE
        above[g["row"]] = G_TOP
        below[g["row"] + g.get("rs", 1) - 1] = G_SIDE
    gap = min(ch.get("gap", 300), (CW - sum(cols) - sum(left) - sum(right)) / (len(cols) - 1))
    col_x = [CX0 + sum(cols[:c]) + c * gap + sum(left[:c + 1]) + sum(right[:c]) for c in range(len(cols))]
    span_w = lambda n: sum(cols[n["col"]:n["col"] + n.get("cs", 1)]) + gap * (n.get("cs", 1) - 1)
    width_of = {}
    for n in nodes:
        sw = span_w(n)
        w = n.get("w") or (min(sw, width(n["title"], STEP_T, weight=600) + 2 * SPAD + 8) if n["kind"] in ("stop", "pass_", "flag", "ask", "link") and not n["sub"] else sw)
        width_of[n["key"]] = (col_x[n["col"]] + {"l": 0, "r": sw - w}.get(n.get("align"), (sw - w) / 2), w)
    row_h = [0] * rows
    for n in nodes:
        if n.get("rs", 1) == 1:
            row_h[n["row"]] = max(row_h[n["row"]], node_h(n, width_of[n["key"]][1]))
    rgap = ch.get("rgap", 110)
    row_y = [top + sum(row_h[:r]) + r * rgap + sum(above[:r + 1]) + sum(below[:r]) for r in range(rows)]
    bx = {}
    for n in nodes:
        x, w = width_of[n["key"]]
        r, rs = n["row"], n.get("rs", 1)
        span_h = row_y[r + rs - 1] + row_h[r + rs - 1] - row_y[r]
        h = node_h(n, w)
        bx[n["key"]] = Box(n["key"], x, row_y[r] + (span_h - h) / 2, w, h)
    for g in groups:
        c2, r2 = g["col"] + g.get("cs", 1) - 1, g["row"] + g.get("rs", 1) - 1
        x0, x1 = col_x[g["col"]] - G_SIDE + 8, col_x[c2] + cols[c2] + G_SIDE - 8
        y0, y1 = row_y[g["row"]] - G_TOP + 12, row_y[r2] + row_h[r2] + G_SIDE - 8
        bx[g["key"]] = Box(g["key"], x0, y0, x1 - x0, y1 - y0)
    return bx, max(b.b for b in bx.values())


def chart_arrow(s, bx, a):
    """mode h: straight across; v: straight down or up; vh: down, then across; hv: across, then down;
    hh: across, down, across; u: down, across, down into the target's top."""
    p, q = bx[a["src"]], bx[a["dst"]]
    mode = a["mode"]
    sx = p.x + a["sx"] * p.w if "sx" in a else None
    sy = p.y + a["sy"] * p.h if "sy" in a else None
    dx = q.x + a["dx"] * q.w if "dx" in a else None
    if mode == "h":
        lo, hi = max(p.y, q.y), min(p.b, q.b)
        y = sy or ((lo + hi) / 2 if lo < hi else p.cy)
        pts = [p.right(y), q.left(y)] if q.x > p.r else [p.left(y), q.right(y)]
    elif mode == "v":
        lo, hi = max(p.x, q.x), min(p.r, q.r)
        x = sx or dx or ((lo + hi) / 2 if lo < hi else p.cx)
        pts = [p.bot(x), q.top(x)] if q.y > p.b else [p.top(x), q.bot(x)]
    elif mode == "vh":
        x = sx or p.cx
        pts = [p.bot(x) if q.cy > p.b else p.top(x), (x, q.cy), q.left() if q.x > x else q.right()]
    elif mode == "hv":
        y, x = sy or p.cy, dx or q.cx
        pts = [p.right(y) if x > p.r else p.left(y), (x, y), q.top(x) if q.y > y else q.bot(x)]
    elif mode == "u":
        x1, x2 = sx or p.cx, dx or q.cx
        ym = q.y - a.get("drop", 55)
        pts = [p.bot(x1), (x1, ym), (x2, ym), q.top(x2)]
    else:  # hh
        y1, y2 = sy or p.cy, q.cy
        mx = (p.r + q.x) / 2
        pts = [p.right(y1), (mx, y1), (mx, y2), q.left(y2)]
    arrow(s, pts, a["kind"], both=a["both"], text=a["label"], seg=a.get("seg", 0))


def chart_group(s, g, box):
    check = g.get("kind") == "check"
    s.rect(box.x, box.y, box.w, box.h, 30, fill="rgba(12,132,102,0.06)" if check else "rgba(15,29,25,0.04)",
           extra=f' stroke="{"rgba(12,132,102,0.45)" if check else "rgba(15,29,25,0.22)"}" stroke-width="2" stroke-dasharray="10 7"')
    s.text(box.x + 28, box.y + 46, g["title"], 30, face="display", weight=700, fill=C["jade"] if check else C["ink2"])
    if g.get("sub"):
        s.text(box.x + 28 + width(g["title"], 30, "display", 700) + 18, box.y + 46, g["sub"], 23, fill=C["ink2"])


def chart_node(s, n, box):
    """A step (a small rounded box, title and a short note) or a box (heading, line, chips, steps, points)."""
    kind = n["kind"]
    if kind in STEPS:
        fill, stroke, color, dashed = STEPS[kind]
        sw = 3 if kind in ("decide", "test") else 2
        s.rect(box.x, box.y, box.w, box.h, min(box.h / 2, 34), fill=fill,
               extra=f' stroke="{stroke}" stroke-width="{sw}"' + (' stroke-dasharray="8 6"' if dashed else ""))
        title, sub = step_lines(n, box.w)
        y = box.cy - (len(title) * STEP_T * 1.22 + (8 + len(sub) * STEP_S * 1.36 if sub else 0)) / 2
        for line in title:
            s.text(box.cx, y + STEP_T * 0.95, line, STEP_T, weight=600, fill=color, anchor="middle")
            y += STEP_T * 1.22
        y += 8
        for line in sub:
            s.text(box.cx, y + STEP_S * 1.0, line, STEP_S, fill=C["ink2"], anchor="middle")
            y += STEP_S * 1.36
        return
    frame(s, box)
    y = face(s, box) + 10
    dark = kind == "signer"
    for row in chip_rows(n["chips"], box.w - 2 * PAD) if n.get("chips") else []:
        x = box.x + PAD
        for c in row:
            x += chip(s, x, y, c, fill="#2a3a35" if dark else C["well"], color=C["on_action"] if dark else C["ink"]) + 12
        y += 62
    for row in step_rows(n["steps"], box.w - 2 * PAD) if n.get("steps") else []:
        x = box.x + PAD
        for i, (label, cw) in enumerate(row):
            chip(s, x, y, label, 24, C["jade_soft"], C["jade"])
            if i < len(row) - 1:
                s.add(f'<path d="M{x + cw + 10},{y + 28} h26" stroke="{C["jade"]}" stroke-width="3" marker-end="url(#m-local)"/>')
            x += cw + 60
        y += 62
    y += 4
    for line, first in point_lines(n.get("points", []), box.w):
        if first:
            s.add(f'<circle cx="{box.x + PAD + 5}" cy="{y + POINT * 0.66}" r="4.5" fill="{C["jade"] if not dark else "#7fd6b8"}"/>')
        s.text(box.x + PAD + 22, y + POINT, line, POINT, fill=C["on_action"] if dark else C["ink"])
        y += POINT * 1.42


def components(s, top):
    """Every component chart, one panel each, below the main diagram, on its own lighter band; returns its bottom."""
    band = len(s.parts)
    s.add("")  # the band behind the section, set once its height is known
    s.text(M, top + 80, CH.SECTION[0], 80, face="display", weight=700, fill=C["ink"], ls="-0.02em")
    y = top + 130
    for line in wrap(CH.SECTION[1], 3400, 30):
        s.text(M, y + 30, line, 30, fill=C["ink2"])
        y += 42
    y += 70
    for ch in CH.CHARTS:
        for n in ch["nodes"]:
            K.B[n["key"]] = n
            if n["kind"] in KINDS:
                KINDS[n["kind"]].add(n["key"])
        bx, grid_b = chart_layout(ch, y + 260)
        s.rect(M, y, W - 2 * M, grid_b + 80 - y, 40, fill="rgba(15,29,25,0.025)",
               extra=f' id="chart-{ch["n"]}" stroke="rgba(15,29,25,0.10)" stroke-width="2"')
        s.add(f'<circle cx="{CX0 + 34}" cy="{y + 92}" r="34" fill="{C["ink"]}"/>')
        s.text(CX0 + 34, y + 104, str(ch["n"]), 34, face="display", weight=700, fill=C["on_action"], anchor="middle")
        s.text(CX0 + 96, y + 110, ch["title"], 52, face="display", weight=700, fill=C["ink"], ls="-0.01em")
        s.text(CX0 + 96, y + 162, ch["line"], 30, fill=C["ink2"])
        for g in ch.get("groups", []):
            chart_group(s, g, bx[g["key"]])
        for a in ch["arrows"]:
            chart_arrow(s, bx, a)
        for n in ch["nodes"]:
            chart_node(s, n, bx[n["key"]])
        for n in ch["nodes"]:
            for t in n.get("tags", []):
                tag(s, bx[n["key"]], K.TAGS[t], stop=t == "nosign")
        draw_labels(s, C["sheet"])
        LABELS.clear()
        y = grid_b + 80 + 90
    s.parts[band] = (f'<rect x="0" y="{top - 90}" width="{W}" height="{y + 40 - top + 90}" fill="{C["sheet"]}"/>'
                     f'<path d="M0,{top - 90} H{W}" stroke="rgba(15,29,25,0.16)" stroke-width="3"/>')
    return y


def build(out):
    s = Svg(W, 100)
    s.defs.append(DEFS)
    s.add("")  # background, set once the height is known
    header(s)
    bx = layout(730)
    bottom = max(b.b for b in bx.values()) + 90
    zones(s, bx, bottom)
    connections(s, bx)
    draw_boxes(s, bx)
    draw_labels(s)
    s.text(M, bottom + 70, K.META["source"], 22, fill=C["ink3"])
    s.text(W - M, bottom + 70, "Generated by diagram/source/build.py from content.py", 22, fill=C["ink3"], anchor="end")
    LABELS.clear()
    s.h = int(components(s, bottom + 220) + 40)
    s.parts[0] = f'<rect width="{W}" height="{s.h}" fill="{C["ground"]}"/>'
    all_details(s, bx, int(bottom + 120))  # placed as if the main diagram ended the page, so its cards stay inside it
    open(out, "w").write(s.render(K.META["title"], K.META["subtitle"]))


if __name__ == "__main__":
    build(sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).parent.parent / f"{K.META['team']}_architecture.svg"))
