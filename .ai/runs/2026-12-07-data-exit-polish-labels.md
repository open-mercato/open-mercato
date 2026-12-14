# Fix Polish Data Exit labels

Replace the two English labels in the Polish Data Exit dictionary that fail the translation debt check and block the search-token provider spec PR (#11895).

Scope covers Polish labels and exact-match entries for valid Spanish and German translations. The translation debt gate stays active.

## Progress

PR: #11896

> Convention: `- [ ]` pending, `- [x]` done. Append the commit SHA when a step lands.

### Phase 1 — Correct the locale

- [x] 1.1 Translate both labels and verify the translation debt gate. — 3ca5facb72
