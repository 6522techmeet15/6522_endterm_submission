# apps/web: the React wallet page

The wallet page, built with Vite + React + Tailwind. It replaced the old `apps/demo-web`.

Before changing how anything looks, read [FRONTEND_DESIGN_GUIDELINES.md](FRONTEND_DESIGN_GUIDELINES.md).

## Commands

| What                   | Command                                    |
| ---------------------- | ------------------------------------------ |
| Dev server (port 5173) | `pnpm dev:web`                             |
| Production build       | `pnpm build:web` (to `dist/web`)           |
| Tests (whole repo)     | `pnpm test`                                |
| Type check             | `pnpm typecheck` (checks this app as well) |
| Lint                   | `pnpm lint` (includes the rules of hooks)  |

## Folders

```
apps/web/
├── index.html            the page shell and its CSP
├── vite.config.ts        React, Tailwind, script-src; the rest from packages/shared/config/page-server.ts
└── src/
    ├── main.tsx          starts React
    ├── App.tsx           page layout
    ├── styles.css        Tailwind and the design tokens
    ├── components/ui/    small shared pieces: Button, Badge, Callout, Dialog, Icon…
    ├── features/<name>/  one folder per feature: components/, hooks/, lib/ (pure logic)
    ├── layout/           the page frame: top bar and chats drawer
    ├── providers/        the app's services (AccessController, wallet…) made available to React
    ├── lib/              config.ts, format.ts, utils.ts: shared by several features
    └── dev/              dev only: the building-block gallery (?gallery) and the preauth lab
```

## Conventions

- **Small components with one job.** Logic goes into hooks or pure functions in `lib/`, not into
  the markup. Named exports only.
- **Imports inside the app start with `@/`** (`@/components/ui/button`), and imports from `packages/`
  with `#packages/` (`#packages/core/wallet/index.js`; Node subpath imports, set in the root
  `package.json` `imports`, so Node, TypeScript, Vite and Vitest all read it). Core packages are
  imported through their `index.js`, as in the rest of the repo.
- **Styling is Tailwind classes.** No `style={{…}}` objects and no new CSS files; shared values
  are tokens in `styles.css`.
- **Tests live in the repo's `tests/apps/web/`** (mirroring `src/`; sample data in `fixtures.ts`), end-to-end
  tests in `tests/e2e/`. Component tests start with `// @vitest-environment jsdom` and import from
  `tests/apps/web/test-utils` (it cleans up after each test).
- **Short code, few comments.** Write the shortest clear version; comment only when the why is not
  obvious (security rules, surprising choices).
- **Few, purposeful files.** Small helpers go into an existing file that fits (`lib/utils.ts`, a
  feature's `lib/`), not a new one-function file. One file per UI component.
- **Reuse, don't copy.** When the same markup or logic is needed in a second place, move it into
  `components/ui/` or a `lib/` function. Don't build shared pieces before a second use exists.
- **Code style follows the repo**: double quotes, semicolons.

## Rules that must not be broken

- **Test hooks stay.** The element ids, class names, `data-*` attributes, `<dt>`/`<dd>` labels and
  wording that whassup-world reads (map, section 6) are kept on the new components, next to the
  Tailwind classes. Changing one means updating whassup-world in the same change.
- **No HTML from strings**, except in the one `<Markdown>` component that shows the model's replies
  through the existing sanitizer. Nothing else uses `dangerouslySetInnerHTML`.
- **No inline scripts and no new outside addresses.** The CSP allows only the page's own script
  files (plus a dev-only nonce for React's hot reload). A new server the page talks to must be added
  to the connect-src list in `packages/shared/config/page-server.ts`.
- **The security behaviour of the old page is kept exactly** (map, section 7): approve binds the
  digest shown, ticks are the user's only, app messages never look like model text, a new chat
  resets the intent layer and automation guard, and a reopened chat rebuilds the intent layer from its
  own finished turns (`replayIntent`) and keeps automatic payments off.
