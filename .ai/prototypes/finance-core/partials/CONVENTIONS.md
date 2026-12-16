# Partials — conventions for the Finance prototype

`node build.mjs` (Node 24) assembles
`storyboard.html` from `partials/*.html` (sorted by `meta.order`) and `partials.css` from `partials/*.css`.
Open `http://127.0.0.1:8899/index.html` (server already running) to review.

## One file per review state

A **page** partial:

```html
<!--meta
{ "id": "s06", "order": 6, "label": "06 Plan kont", "title": "Plan kont",
  "task": "One sentence: who does what here.",
  "nav": "ledger", "crumb": "Plan kont", "url": "/backend/finance/accounts",
  "refs": ["SPEC-024 §Chart of Accounts", "Figma 14:33416"],
  "notes": ["Behavior the static screen cannot show."],
  "height": 964 }
meta-->
…HTML placed inside <main class="fin-page"> (the shell adds sidebar + topbar)…
```

A **dialog / popover** partial (reuses the base page, draws an overlay on top):

```html
<!--meta
{ "id": "s06-dodaj-konto", "order": 6.1, "label": "06a Plan kont — dodaj konto",
  "task": "…", "base": "s06", "overlay": "modal", "refs": ["Figma 14:41453"], "notes": ["…"] }
meta-->
<div class="fin-modal w-600">
  <div class="fin-modal-head"><div><b>Dodaj konto</b><small>Nowe konto w planie kont</small></div>
    <button class="fin-modal-close" type="button" aria-label="Zamknij" data-goto="s06"><svg><use href="#ic-x"/></svg></button></div>
  <div class="fin-modal-body">…</div>
  <div class="fin-modal-foot"><button class="btn btn-outline" type="button" data-goto="s06">Anuluj</button><button class="btn btn-primary" type="button" data-goto="s06">Zapisz konto</button></div>
</div>
```

`"overlay": "modal"` renders a scrim (centered box, offset from the top — add class `center` on the overlay via `"overlay": "modal center"` for vertically centered dialogs).
`"overlay": "popover"` renders no scrim: position the element yourself with `class="fin-popover"` or `class="fin-combo"` plus an inline `style="top:…;left:…"` (rem units; inline positioning is the only allowed inline style besides chart bar heights and widths).

Ids: pages `sNN` (two digits, `s22a` for 22a), overlays `sNN-<slug>`. Ids are stable once reviewed — do not rename.
Ordering: page `N`, its overlays `N.1`, `N.2`, …

## Navigation (`data-goto`)

- Every button/link that leads somewhere gets `data-goto="<id>"`; links also get `href="#<id>"`.
- Page ids for cross-links: s01 pulpit, s02 nowy zapis, s03 faktura zakupowa, s04 uzgodnienie bankowe, s05 zamknięcie okresu, s06 plan kont, s07 kontrola faktury, s08 faktura sprzedaży, s09 rozliczenie wpłaty, s10 paczka płatności, s11 sprawozdania, s12 dziennik audytu, s13 kody podatkowe, s14 raport VAT, s15 waluty, s16 budżety, s17 obieg akceptacji, s18 saldo konta, s19 różnica ponad tolerancję, s20 bank brak dopasowania, s21 blokada zamknięcia, s22 wniosek ponad budżet, s22a wniosek przekazany, s23 wpłata częściowa, s24 różnica kursowa, s25 zapis wybór konta, s26 zapis brak bilansu, s27 zapis okres zamknięty, s27-po-zmianie.
- In a dialog: the X and "Anuluj" go back to the base page; the primary action goes to the next state (a confirmation dialog, or the page that shows the result).
- Buttons with no sensible target stay plain `<button type="button">` (the engine dims them in "Show hotspots" mode).

## Markup and styling

- Use the classes in `finance.css` first (shell, `.fin-head`, `.fin-section`, `.fin-kpi`, `.fin-hero`, `.fin-bars`, `.fin-line`, `.fin-table`, `.fin-field`/`.fin-input`/`.fin-select`, `.fin-pill`, `.fin-checklist`, `.fin-modal`, …) and `components.css` (`.btn`, `.badge`, …). Read `partials/s01.html` as the reference.
- Screen-specific CSS goes in `partials/<id>.css`, scoped under a screen class you add to your root element (e.g. `.s06-tree …`). Never edit `finance.css`, `build.mjs`, `icons.mjs`, `tokens.css`.
- Tokens only: `var(--…)` from `tokens.css`; `color-mix()` on tokens is fine. No hex/rgb, no hardcoded Tailwind colors, no `dark:` overrides.
- Icons: `<svg><use href="#ic-<name>"/></svg>` with names from `icons.mjs`. Need another Lucide icon? Add it to your partial's `meta.icons` as `{"name": "<path …/>"}` (24×24 Lucide paths). No emoji, no hand-drawn glyphs.
- Copy: Polish, exactly as in the Figma screenshot (amounts, dates, references, labels). Numbers use `class="num"`. Minus sign is `−` (U+2212).
- Semantics: `<table class="fin-table">` for tables, `<button>`/`<a>` for actions, `aria-checked` on `.fin-check`/`.fin-radio`, `aria-selected` on tabs.
- Fidelity: match layout, hierarchy, spacing and states of the Figma frame (1440×H; the content column is 1168 px). Check your work in the browser at `http://127.0.0.1:8899/index.html#<id>` (reload after `node build.mjs`).
- `height` in meta = the Figma frame height (964, 984, 1016, 1024, 1040 …) so the frame does not clip; overlays inherit the base height unless they set their own.

## Figma access

The visual source for every screen is the Figma file `0Kcw9ACqDzXdTQsuVCkEJu`.
