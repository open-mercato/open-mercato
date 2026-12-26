# Enterprise Module License

`@open-mercato/enterprise` and every companion `packages/enterprise-*` (`@open-mercato/enterprise-*`) package — including the Enterprise Document OCR providers (`@open-mercato/enterprise-ocr-provider-tesseract`, `@open-mercato/enterprise-ocr-provider-ollama`, `@open-mercato/enterprise-ocr-provider-openrouter`, `@open-mercato/enterprise-ocr-provider-azure`, `@open-mercato/enterprise-ocr-provider-google`, `@open-mercato/enterprise-ocr-provider-claude`, `@open-mercato/enterprise-ocr-provider-antigravity`, `@open-mercato/enterprise-ocr-provider-codex`), the [Enterprise Google Calendar provider](../enterprise-channel-google-calendar/LICENSE.md) (`@open-mercato/enterprise-channel-google-calendar`), Enterprise queue drivers (`@open-mercato/enterprise-queue-*`), the [Enterprise Kafka browser event transport](../enterprise-event-transport-kafka/LICENSE.md) (`@open-mercato/enterprise-event-transport-kafka`), Enterprise backup storage drivers (`@open-mercato/enterprise-backup-storage-*`), the [Enterprise ElevenLabs voice agents integration](../enterprise-elevenlabs/LICENSE.md) (`@open-mercato/enterprise-elevenlabs`), and managed cloud cache providers — are commercial software.

For Calendar Sync, the provider-neutral Calendar Sync Hub (`@open-mercato/calendar-sync`) and shared Google OAuth library (`@open-mercato/google-auth`) are MIT open source; the Google Calendar provider (`@open-mercato/enterprise-channel-google-calendar`) is a commercial Enterprise package and activates only when `OM_ENABLE_ENTERPRISE_MODULES=true`.

For Document OCR, **only** the default OpenAI provider (`@open-mercato/ocr-provider-openai`) is MIT open source as part of Open Mercato Core; all additional first-party OCR providers (`@open-mercato/enterprise-ocr-provider-*`) are commercial Enterprise packages and activate only when `OM_ENABLE_ENTERPRISE_MODULES=true`.

## Allowed without a commercial license

You may use these packages optionally for non-production, developer-only evaluation purposes.

## Not allowed without a commercial license from Open Mercato sp. z o.o.

You may not:
- use these packages in production,
- use these packages for any commercial purpose,
- reproduce, redistribute, sublicense, or publish these packages,
- modify, refactor, reverse engineer, derive from, or generate new features based on these packages.

A valid commercial license is required for production or commercial use.

For licensing terms, the `packages/enterprise-*` package naming convention, included Enterprise packages, permissions, and partnership model details, see [`README.md`](README.md) and [`TERMS.md`](TERMS.md).

The separate [Enterprise queue encryption package](../enterprise-queue-encryption/LICENSE.md) is covered by the same commercial terms.
