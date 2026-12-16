# Enterprise Module License

`@open-mercato/enterprise` and every companion `packages/enterprise-*` (`@open-mercato/enterprise-*`) package — including the Enterprise Document OCR providers (`@open-mercato/enterprise-ocr-provider-tesseract`, `@open-mercato/enterprise-ocr-provider-ollama`, `@open-mercato/enterprise-ocr-provider-openrouter`, `@open-mercato/enterprise-ocr-provider-azure`, `@open-mercato/enterprise-ocr-provider-google`, `@open-mercato/enterprise-ocr-provider-claude`, `@open-mercato/enterprise-ocr-provider-antigravity`, `@open-mercato/enterprise-ocr-provider-codex`), Enterprise queue drivers (`@open-mercato/enterprise-queue-*`), the [Enterprise Kafka browser event transport](../enterprise-event-transport-kafka/LICENSE.md) (`@open-mercato/enterprise-event-transport-kafka`), Enterprise backup storage drivers (`@open-mercato/enterprise-backup-storage-*`), Enterprise full-text search providers ([`@open-mercato/enterprise-search-kit`](../enterprise-search-kit/LICENSE.md), [`@open-mercato/enterprise-search-algolia`](../enterprise-search-algolia/LICENSE.md), [`@open-mercato/enterprise-search-aws-opensearch`](../enterprise-search-aws-opensearch/LICENSE.md), [`@open-mercato/enterprise-search-azure-ai-search`](../enterprise-search-azure-ai-search/LICENSE.md), [`@open-mercato/enterprise-search-gcp-vertex-ai-search`](../enterprise-search-gcp-vertex-ai-search/LICENSE.md)), and managed cloud cache providers — are commercial software.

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
