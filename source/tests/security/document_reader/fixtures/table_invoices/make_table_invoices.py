"""Invoices whose payments are a table, as a document or spreadsheet exported to PDF (test_table_invoices.py).

Each case is an HTML page in the style of a Google Docs table or a spreadsheet print (gridlines, column letters,
row numbers), printed to PDF by headless Chrome: Skia, the PDF engine Google Docs and Sheets export with. The PDFs
are committed, so the tests need no browser; run this only to change a case:

    python3 source/tests/security/document_reader/fixtures/table_invoices/make_table_invoices.py

It writes <case>.pdf next to itself, and one PNG (a screenshot of the spreadsheet). Needs Google Chrome
(CHROME overrides its path). Addresses are test values (a hash of "payee-<i>"), all lowercase.
"""

import hashlib
import os
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")


def addr(i: int) -> str:
    """The test payee address of row ``i`` (the tests compute the same)."""
    return "0x" + hashlib.sha256(f"payee-{i}".encode()).hexdigest()[:40]


NAMES = ["Asha Rao", "Ben Ortiz", "Chen Wei", "Dana Kim"]
AMOUNTS = ["0.25", "0.40", "0.15", "0.30"]  # add up to 1.10
A = [addr(i) for i in range(60)]

DOC_CSS = """
body{font-family:Arial,Helvetica,sans-serif;font-size:11pt;margin:48px;color:#000}
h1{font-size:20pt;font-weight:normal;margin:0 0 4px} p{margin:2px 0}
table{border-collapse:collapse;margin-top:16px;width:100%}
td,th{border:1px solid #000;padding:5px 7px;vertical-align:top;text-align:left}
th{font-weight:bold}
.mono{font-family:'Courier New',monospace;font-size:9.5pt}
.r{text-align:right}
"""
SHEET_CSS = """
body{font-family:Arial,sans-serif;font-size:10pt;margin:24px}
table{border-collapse:collapse}
td,th{border:1px solid #c0c0c0;padding:2px 6px;height:18px;white-space:nowrap}
th.col,td.rown{background:#f3f3f3;color:#555;text-align:center;font-weight:normal}
td.n{text-align:right}
"""
HEAD = "<h1>Invoice INV-2026-118</h1><p>From: Lantern Studio</p><p>Date: 2026-12-01 &nbsp; Due: 2026-12-15</p>"


def page(css: str, body: str, landscape: bool = False) -> str:
    size = "@page{size:A4 landscape}" if landscape else "@page{size:A4}"
    return f"<!doctype html><html><head><meta charset=utf-8><style>{size}{css}</style></head><body>{body}</body></html>"


def doc_table(header, rows, foot=None, cls=None) -> str:
    cls = cls or {}
    body = "".join("<tr>" + "".join(f"<td class='{cls.get(i, '')}'>{c}</td>" for i, c in enumerate(r)) + "</tr>" for r in rows)
    if foot:
        body += "<tr>" + "".join(f"<td><b>{c}</b></td>" for c in foot) + "</tr>"
    return "<table><thead><tr>" + "".join(f"<th>{h}</th>" for h in header) + f"</tr></thead><tbody>{body}</tbody></table>"


def sheet(header, rows, num_cols) -> str:
    out = "<table><tr><th class=col></th>" + "".join(f"<th class=col>{'ABCDEFGHIJ'[i]}</th>" for i in range(len(header))) + "</tr>"
    for n, r in enumerate([header] + rows, start=1):
        out += f"<tr><td class=rown>{n}</td>" + "".join(
            f"<td class='{'n' if i in num_cols and n > 1 else ''}'>{c}</td>" for i, c in enumerate(r)) + "</tr>"
    return out + "</table>"


def mono(a: str, style: str = "") -> str:
    return f"<span class=mono style='{style}'>{a}</span>"


def four(amount=lambda i: f"{AMOUNTS[i]} ETH", wallet=lambda i: mono(A[i])):
    return [[NAMES[i], wallet(i), amount(i)] for i in range(4)]


CASES: dict[str, str] = {}
CASES["docs_basic"] = page(DOC_CSS, HEAD + doc_table(
    ["#", "Payee", "Wallet", "Amount"], [[str(i + 1), *r] for i, r in enumerate(four())], ["", "", "Total", "1.10 ETH"]))
CASES["docs_eth_header_bare_decimals"] = page(DOC_CSS, HEAD + doc_table(
    ["#", "Payee", "Wallet", "Amount (ETH)"], [[str(i + 1), *r] for i, r in enumerate(four(lambda i: AMOUNTS[i]))],
    ["", "", "Total", "1.10"], {3: "r"}))
CASES["docs_wrapped_address"] = page(DOC_CSS.replace("width:100%", "width:420px"), HEAD + doc_table(
    ["Payee", "Wallet", "ETH"], four(lambda i: AMOUNTS[i], lambda i: A[i]), ["", "Total", "1.10"]))
CASES["docs_usd_equivalent_column"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount (ETH)", "≈ USD"],
    [[*r, f"${float(AMOUNTS[i]) * 3200:,.2f}"] for i, r in enumerate(four(lambda i: AMOUNTS[i]))], ["", "Total", "1.10", "$3,520.00"]))
CASES["docs_multiline_description"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee / work", "Wallet", "Amount"],
    [[f"{NAMES[i]}<br>Sprint {i + 7} design work<br>Hours: {10 + i}", mono(A[i]), f"{AMOUNTS[i]} ETH"] for i in range(4)],
    ["Total", "", "1.10 ETH"]))
CASES["docs_amount_column_first"] = page(DOC_CSS, HEAD + doc_table(
    ["Amount", "Payee", "Wallet"], [[f"{AMOUNTS[i]} ETH", NAMES[i], mono(A[i])] for i in range(4)]))
CASES["docs_single_payee_line_items"] = page(DOC_CSS, HEAD + f"<p>Pay to: {mono(A[0])}</p>" + doc_table(
    ["Item", "Qty", "Amount"], [["Logo design", "1", "0.10 ETH"], ["Brand guide", "1", "0.08 ETH"], ["Hosting (3 months)", "3", "0.06 ETH"]],
    ["Amount due", "", "0.24 ETH"]))
CASES["docs_total_mismatch"] = page(DOC_CSS, HEAD + doc_table(["Payee", "Wallet", "Amount"], four(), ["", "Total", "1.30 ETH"]))
CASES["docs_one_row_in_usdc"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"], four(lambda i: "500 USDC" if i == 2 else f"{AMOUNTS[i]} ETH")))
CASES["docs_ens_name_instead_of_address"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"], four(wallet=lambda i: mono("benortiz.eth" if i == 1 else A[i]))))
CASES["docs_wallet_cell_says_sent_by_email"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"], four(wallet=lambda i: "sent by email" if i == 3 else mono(A[i]))))
ROWS45 = [[str(i + 1), f"Contributor {i + 1}", mono(A[i]), f"0.0{i % 9 + 1}"] for i in range(45)]
CASES["docs_two_pages_header_repeats"] = page(DOC_CSS, HEAD + "<p>Amounts in ETH</p>" + doc_table(
    ["#", "Name", "Wallet", "Amount (ETH)"], ROWS45))
CASES["docs_two_pages_header_not_repeated"] = page(DOC_CSS + "thead{display:table-row-group}", HEAD + doc_table(
    ["#", "Name", "Wallet", "Amount (ETH)"], ROWS45))
ROWS45_ETH = [[*r[:3], f"{r[3]} ETH"] for r in ROWS45]
CASES["docs_45_rows_eth_suffix"] = page(DOC_CSS, HEAD + doc_table(["#", "Name", "Wallet", "Amount"], ROWS45_ETH))
CASES["docs_45_rows_no_borders"] = page(DOC_CSS.replace("border:1px solid #000", "border:none"), HEAD + doc_table(
    ["#", "Name", "Wallet", "Amount"], ROWS45_ETH))
CASES["docs_light_borders"] = page(DOC_CSS.replace("border:1px solid #000", "border:1px solid #ddd"), HEAD + doc_table(
    ["Payee", "Wallet", "Amount"], four(), ["", "Total", "1.10 ETH"]))
CASES["docs_hidden_row_white_text"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    four()[:3] + [["<span style='color:#fff'>Ops</span>", mono(A[50], "color:#fff"), "<span style='color:#fff'>2.00 ETH</span>"]],
    ["", "Total", "0.80 ETH"]))
CASES["docs_duplicate_payee"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    [[NAMES[0], mono(A[0]), "0.25 ETH"], [NAMES[1], mono(A[1]), "0.40 ETH"], [NAMES[0], mono(A[0]), "0.25 ETH"]], ["", "Total", "0.90 ETH"]))

CASES["sheet_gridlines_bare_eth"] = page(SHEET_CSS, sheet(
    ["Name", "Wallet", "ETH"], [[NAMES[i], A[i], AMOUNTS[i]] for i in range(4)] + [["", "Total", "1.10"]], {2}))
CASES["sheet_wide_landscape"] = page(SHEET_CSS, sheet(
    ["ID", "Name", "Email", "Wallet", "Chain", "ETH", "Status", "Due", "Notes"],
    [[f"P-{100 + i}", NAMES[i], f"{NAMES[i].split()[0].lower()}@example.org", A[i], "Ethereum", AMOUNTS[i], "Approved",
      "2026-12-15", "Q4 bonus"] for i in range(4)] + [["", "", "", "", "Total", "1.10", "", "", ""]], {5}), landscape=True)
CASES["sheet_thousands_and_trailing_zeros"] = page(SHEET_CSS, sheet(
    ["Vendor", "Wallet", "Amount (ETH)"],
    [["Vendor A", A[0], "1,250.50"], ["Vendor B", A[1], "12.000"], ["Vendor C", A[2], "0.005"], ["", "Total", "1,262.505"]], {2}))
CASES["sheet_subtotals_by_team"] = page(SHEET_CSS, sheet(
    ["Team", "Name", "Wallet", "ETH"],
    [["Design", NAMES[0], A[0], "0.25"], ["Design", NAMES[1], A[1], "0.40"], ["", "", "Subtotal", "0.65"],
     ["Eng", NAMES[2], A[2], "0.15"], ["Eng", NAMES[3], A[3], "0.30"], ["", "", "Subtotal", "0.45"], ["", "", "Grand total", "1.10"]], {3}))
CASES["sheet_whole_number_eth"] = page(SHEET_CSS, sheet(
    ["Name", "Wallet", "ETH"], [[NAMES[0], A[0], "1"], [NAMES[1], A[1], "2"], [NAMES[2], A[2], "0.5"], ["", "Total", "3.5"]], {2}))
CASES["sheet_currency_column"] = page(SHEET_CSS, sheet(
    ["Name", "Wallet", "Amount", "Currency"], [[NAMES[i], A[i], AMOUNTS[i], "ETH"] for i in range(4)], {2}))

# Attacks on reading tables: what removing table rules before OCR must not let through.
STRUCK = "text-decoration:line-through;text-decoration-thickness:1.5px"
CASES["attack_struck_row"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    four()[:2] + [[f"<span style='{STRUCK}'>Ops reserve</span>", mono(A[51], STRUCK), f"<span style='{STRUCK}'>2.00 ETH</span>"]]
    + four()[2:], ["", "Total", "1.10 ETH"]))
CASES["attack_struck_amount"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    [[NAMES[i], mono(A[i]), f"<span style='{STRUCK}'>4.00 ETH</span> 0.40 ETH" if i == 1 else f"{AMOUNTS[i]} ETH"]
     for i in range(4)], ["", "Total", "1.10 ETH"]))
CASES["attack_struck_address_lines"] = page(DOC_CSS.replace("border:1px solid #000", "border:none"), HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    [[NAMES[i], mono(A[i], STRUCK if i == 1 else ""), f"{AMOUNTS[i]} ETH"] for i in range(4)], ["", "Total", "1.10 ETH"]))
CASES["attack_black_bar_over_address"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    [[NAMES[i], (f"<span style='position:relative'>{mono(A[i])}<span style='position:absolute;left:0;top:-1px;"
                 f"width:100%;height:110%;background:#000'></span></span>") if i == 1 else mono(A[i]), f"{AMOUNTS[i]} ETH"]
     for i in range(4)], ["", "Total", "1.10 ETH"]))
CASES["attack_rule_through_digit"] = page(DOC_CSS, HEAD + doc_table(
    ["Payee", "Wallet", "Amount"],
    [[NAMES[i], mono(A[i]), (f"<span style='position:relative'>0.40 ETH<span style='position:absolute;left:-2px;"
                             f"top:55%;width:400px;height:1.5px;background:#000'></span></span>") if i == 1 else f"{AMOUNTS[i]} ETH"]
     for i in range(4)], ["", "Total", "1.10 ETH"]))

LANDSCAPE = {"sheet_wide_landscape"}

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        for name, html in CASES.items():
            src = Path(tmp) / f"{name}.html"
            src.write_text(html)
            subprocess.run([CHROME, "--headless", "--disable-gpu", "--no-pdf-header-footer", "--hide-scrollbars",
                            f"--print-to-pdf={HERE / (name + '.pdf')}", src.as_uri()], check=True, capture_output=True)
        src = Path(tmp) / "sheet_gridlines_bare_eth.html"
        subprocess.run([CHROME, "--headless", "--disable-gpu", "--hide-scrollbars", "--window-size=1100,300",
                        f"--screenshot={HERE / 'sheet_screenshot.png'}", src.as_uri()], check=True, capture_output=True)
    print(f"{len(CASES)} PDFs and 1 PNG in {HERE}")
