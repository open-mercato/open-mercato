---
spec: .ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md
---

## Classify existing custom entities before automated GDPR erasure

The entities migration adds privacy policy metadata to custom entity definitions and an anonymization timestamp to stored records. Existing definitions default to `unclassified`.

If a populated unclassified type falls within an Enterprise subject erasure request, destructive apply is blocked. Review the type, declare its policy through `ce.ts` or the custom entity API, and generate a fresh preview. The [data subject requests guide](https://docs.openmercato.com/deployment/gdpr/data-subject-requests#classifying-custom-entities) explains the policy choices.
