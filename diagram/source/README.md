# Diagram source

`../6522_architecture.svg` is generated from this folder. Edit the text, then rebuild.

The diagram follows one chat turn from top to bottom: your input, the checks on it, the request the model reads,
the local and online model routes, the tools, the proposal checks, and the signing controls (the approval card,
your wallet and the session key, the only two keys that can sign). Amber lines leave your computer.

Below it, "Each part, in detail" has one chart per part (`charts.py`): the document reader, the privacy layer, the
guardrails, tool calls and model runs, proposal checks, signing and permissions, and MCP. Each shows how its part works
inside, with small steps, dashed groups and outcome pills (green passes, amber needs you, red stops). They have no
hover: everything is printed. A click on a main-diagram box that one of them explains (`main` in `charts.py`)
scrolls to that chart.

Each box shows only its heading and a short line. Hovering it shows its details (`tip` in `content.py`). This is
plain CSS (`:hover`), no script, and works when the `.svg` is opened in a browser. Viewers that show the SVG as an
image (GitHub's preview, an `<img>` tag) show the diagram without them.

| File | What it holds |
|---|---|
| `content.py` | Every word on the diagram: each box's heading, line and hover details, arrow labels, legend |
| `charts.py` | Every word on the component charts below the main diagram, their grid, groups and arrows |
| `build.py` | Layout and drawing |
| `svgkit.py` | Text measuring in the app's fonts, shapes, font embedding |
| `fonts/` | Onest and Bricolage Grotesque, the wallet page's fonts (SIL OFL 1.1) |

Rebuild (from this folder):

```sh
uv run --no-project --with fonttools==4.60.1 --with brotli==1.1.0 python build.py
```

The SVG embeds subsets of both fonts, so it looks the same in any browser. Colours are the wallet page's
tokens (`source/apps/web/src/styles.css`). The team code in the file name is `META["team"]` in `content.py`.
