# Frontend design guidelines

How the wallet page (`apps/web`) should look and feel. Check every UI change against these before you
open a pull request, whether a person or a coding agent wrote it. `README.md` in this folder has the code
conventions and the rules that must not be broken; this file is about design.

## Who it is for

The app is designed for regular crypto users: normies, not technical people. They don't want to be
confused by a pile of text, reports, cards and extras; they just want to make safe, convenient payments.
Ease of use and convenience are a high priority: when in doubt, choose what is simpler for them.

## The rules

1. **No generic AI look.** That means:
    - no unnecessary text
    - no thin, pixel-looking or monospace fonts
    - no one-liner captions
    - no cards, stacked panels or borders around everything
    - not lots of elements competing for attention
2. **Minimal, elegant, professional, clean, smooth, beautiful and attractive.** All of these at once.
3. **Minimal is not plain.** A black-and-white blank page fails just as much as clutter. The look must be **unique** and **cohesive**.
4. **Every piece of text or UI element must earn its place.** Before keeping any text or UI element, ask:
    1. Should this text or UI element exist at all, or should it be deleted?
    2. If it stays, does it say or show exactly what it means?
5. **Fonts, icons and the whole theme are open.** Agents may download any font or icon set and think through the visual theme if it suits the app better.

## The current look

Change it only on purpose, as part of a theme change, not one component at a time.

- **Colour carries meaning, nothing else:** jade is checked and safe, amber needs your eyes, coral is
  stop, ink is for actions. Don't add a colour for a new meaning without changing the system. The soft
  aura behind an amount is the page's one decoration, and its hue is the safety state.
- **Fonts:** Bricolage Grotesque for display, Onest for everything else. There is no monospace face:
  `--font-mono` maps to Onest, and addresses use Onest with even-width digits.
- **Icons:** Phosphor. Flat and calm; glossy or 3D gradient icons and orbs were rejected.
- **Motion:** animate well where it fits (the living aura, the staggered Home, the sliding tab pill)
  rather than adding token fades everywhere.
- **Tokens** live in `src/styles.css`, and the shared pieces in `src/components/ui/`.

## Desktop and light only

It is a desktop website. Check changes at 1440×900, and don't add phone layouts. The page is light only;
there is no dark palette.

## Decisions from past reviews

These came out of reviewing changes against the rules above:

- **One place per action.** Send, Receive and Swap are on Home. Don't repeat them in a bar on every page.
- **Technical notes go in Settings, not the main page.** For example, who can see the user's internet
  address is in Settings → AI model, not under the chat box.
- **Don't say twice what is already shown.** No words next to an icon that already says it ("passed"
  beside a check mark), no "2 of 3 waiting" beside the queue dots, and no dot inside every badge.
- **No captions under fields and options**, and no description line under every page or section title.
- **Show a state only when it says something.** A transfer card hides its kind, state and progress
  while it is waiting; Token sits under Details. The network stays on every approval card: the page can switch networks, and on Ethereum a payment is real money.
- **No frames to signal a state.** No amber or coral rings around cards and no tinted panels around
  groups; the verdict and the aura already carry the state.
- **Buttons stay quiet.** Rarely used actions (Import, Export, a row's More menu) live in menus or show
  on hover. A dot is enough to say something waits; a numbered badge is not needed.
