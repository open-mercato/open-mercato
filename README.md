# QA Evidence for PR #13382 (`fix/issue-8153-markdown-elevated-dialog`)

Head SHA: `1f2abc2d2e47be1e5444b2f92a7e93a41dcce2b7`
Issue: #8153

Synthetic component-harness screenshots captured in headless Chromium via `packages/ui/__integration__/elevated-markdown-dialog/`. Contains no credentials, tokens, or personal data.

- `01-elevated-select-en.png` — Block type select open inside `<DialogContent elevated>` (`en`)
- `02-elevated-link-popover-en.png` — Create link popover open inside elevated dialog (`en`)
- `03-elevated-image-dialog-en.png` — Insert image nested dialog open inside elevated dialog (`en`)
- `04-elevated-tooltip-en.png` — Bold toolbar tooltip open inside elevated dialog (`en`)
- `05-after-close-interactive-en.png` — After closing elevated dialog (`body` pointer-events `auto`, background counter `1`, Markdown `## Elevated agenda [Docs](https://example.com)`)
- `06-elevated-select-pl.png` — Block type select open inside elevated dialog (`pl`: Akapit / Cytat / Nagłówek 1..5)
