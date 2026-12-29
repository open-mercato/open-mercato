# Remote HTML with many unterminated `&` blocks the event loop in decodeEntities

## Reproduction

Test: `packages/web-research/src/extract/__tests__/entities.test.ts`, recorded with

```
node .ai/sdd/sdd.mjs repro --command "cd packages/web-research && npx jest --config jest.config.cjs src/extract/__tests__/entities.test.ts"
```

Decoding a 1.2 MB string of `&` (no `;` anywhere) takes about 11 s on an M-series Mac; it should take milliseconds.
Fetched pages (`engine.ts` → `extractMainContent` / `htmlToText` → `tokenizeHtml` → `decodeEntities`) and SERP
bodies reach this function unchanged, and the browser adapter passes the rendered DOM up to the tokenizer's 8 MB cap,
where the same input pins the event loop for minutes. The work is synchronous, so no abort signal or deadline can stop it.

## Root cause

`packages/web-research/src/extract/entities.ts`, `decodeEntities`: for every `&` it calls
`input.indexOf(';', start + 1)`, which scans to the end of the string when no `;` follows. Only afterwards does it reject
a match more than 32 characters away (`end - start > 32`). A run of n `&` therefore costs O(n²). The 32-character limit
already defines the longest reference the function accepts, so the search never needs to look further than that window.

## Blast radius

Searched with `grep -rn "indexOf(';'" packages apps` and `grep -rln "function decodeEntities\|decodeHtmlEntities" packages apps`.

- `packages/web-research/src/extract/entities.ts` — affected; fixed here (AC-1). All callers (`tokenizer.ts` text and
  attribute values, used by `extractMainContent`, `htmlToText`, `extractTitle`, the SERP adapters) go through it.
- `packages/ui/src/backend/markdown/markdownToPlainText.ts` `decodeHtmlEntities` — not affected: anchored regexes with
  bounded character classes (`&#(\d+);`, `&([a-zA-Z][a-zA-Z0-9]*);`) that cannot span another `&`, so they are linear.
- `packages/core/src/modules/attachments/lib/documentStructure/engines/docx.ts` `decodeHtmlEntities` — not affected:
  regex with length-bounded alternatives (`\d{1,7}`, `[a-zA-Z]{2,8}`).
- `packages/tillio/src/modules/tillio/lib/normalizer.ts` `decodeHtmlEntities` — not affected: fixed alternation of literals.
- The other `indexOf(';'` hits are tests and integration fixtures.
- Same package, different cause: `extractMainContent` (`src/extract/content.ts`) calls `stack.findLastIndex` for every
  candidate close tag, quadratic on unbalanced markup (Striga 3b08b003). Different file and different fix: follow-up.

##### AC-1: decodeEntities runs in linear time on unterminated references and keeps its decoding behavior
- WHEN `decodeEntities` receives a long run of `&` with no `;` (1.2 MB)
- THEN it returns the input unchanged in under a second
- AND references after such a run (`&amp;`, `&#65;`) are still decoded
- AND a reference whose `;` is more than 32 characters after the `&` is still left verbatim, while one within the window is still considered

## Follow-ups
- Quadratic `stack.findLastIndex` in `extractMainContent` on unbalanced candidate close tags (`packages/web-research/src/extract/content.ts`): https://github.com/open-mercato/open-mercato/issues/13230
