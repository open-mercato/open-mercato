---
pr: 14689
---

## Markdown editor renders stored HTML tags as plain text (#14689)

No database migration.

- The shared rich-text Markdown editor (`MdxEditorImpl` in `@open-mercato/ui`) now transforms stored HTML/JSX elements into inert plain text before rendering them in the editor DOM, preventing stored `<iframe>`, `<form>`, `<input>`, `<button>`, `<script>`, `<link>`, `<div style=...>`, `<span style=...>`, and other raw HTML elements from executing or overlaying the page.
- Legitimate inline formatting tags (`<u>`, `<code>`, `<sup>`, `<sub>` without attributes) and `<img>` elements with safe `src`, `alt`, `title`, `width`, and `height` attributes remain supported; unsafe attributes (`class`, `style`, event handlers), attribute-breaking image URLs, and unsafe image/link URL schemes (`javascript:`, `vbscript:`, `file:`, non-raster `data:`) are stripped or rendered as plain text.
- Opening an existing record that contains stored HTML does not modify its saved value until a user edits and saves the record, at which point HTML tags are persisted as escaped text.
