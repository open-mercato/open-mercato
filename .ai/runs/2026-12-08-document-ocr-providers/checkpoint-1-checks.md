# Checkpoint 1 Checks (Steps 1.1–2.2)

- **Runner**: local (`yarn`)
- **Completed**: Steps 1.1 (characterization), 1.2 (`@open-mercato/shared/lib/ocr/provider` + conformance + bootstrap loader), 1.3 (`@open-mercato/cli` `ocr-providers` generator + watch), 2.1 (`@open-mercato/ocr-provider-openai`), 2.2 (`@open-mercato/ocr-provider-tesseract`)
- **Targeted validation**:
  - `yarn workspace @open-mercato/shared build && test && typecheck` — PASS
  - `yarn workspace @open-mercato/cli build && typecheck` + `ocr-providers`/`generate-watch-*`/`mercato` tests — PASS
  - `yarn workspace @open-mercato/ocr-provider-openai build && test && typecheck` — PASS (conformance + unit tests)
  - `yarn workspace @open-mercato/ocr-provider-tesseract build && test && typecheck` — PASS (conformance + missing-lang/binary tests)
- **UI pass**: Skipped (no UI files touched yet; UI disclosure lands in Phase 4 Step 4.2).
