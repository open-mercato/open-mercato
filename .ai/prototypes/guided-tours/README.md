# Guided Tours interactive backend prototype

This directory contains a static, pre-implementation prototype derived from `.ai/specs/2026-12-10-guided-tours-module.md`.

## Review

Open `index.html` directly, or serve this directory on localhost when browser automation requires HTTP:

```bash
python3 -m http.server 8899 --bind 127.0.0.1
```

Keep the server attached to the current terminal session and stop it immediately after review.

The toolbar supports click-through, presentation, and comment modes. Comments are not live collaboration: they remain in this browser until a reviewer chooses **Export for repository**, replaces `comments.js`, and commits the result. The operation-log format preserves independent replies and deletion tombstones when reviewers merge exports.

## Limitations

- **Not yet verified in a browser.** The authoring environment could not launch a browser, so only static checks were run: every `data-goto` target exists, every icon is defined, no hardcoded colors are used, and the markup is balanced. Before relying on this prototype, review it in both themes and check the click-through.
- The spotlight is drawn with an outset `box-shadow` for simplicity. Production uses a single SVG path with a cutout (see the spec).

- The HTML illustrates flow and layout; it is not production implementation.
- Icons use an embedded SVG sprite instead of `lucide-react`.
- Text is hardcoded instead of translated through `useT()`.
- Sample records must remain synthetic and fictional.
- `tokens.css` is generated. Refresh it with the skill's `sync-tokens.mjs` script rather than editing it.
