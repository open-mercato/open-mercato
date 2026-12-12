---
pr: 11754
---

## Standalone app `.gitignore` ignores the ephemeral test mail capture (#11754)

New apps scaffolded with `create-mercato-app` get a `.gitignore` that ignores `.ai/qa/email-capture.jsonl`. `yarn test:integration:ephemeral` points `OM_TEST_EMAIL_CAPTURE_PATH` at that file, so after a run the mail sent by the tests showed up in `git status` as a new file.

Existing apps own their copy of `.gitignore`. To pick up the fix, add `.ai/qa/email-capture.jsonl` next to the other `.ai/qa/` entries. No runtime change is involved.
