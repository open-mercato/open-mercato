## Attachment image errors (2026-10-07)

`GET /api/attachments/image/{id}` now returns HTTP 422 when the stored image cannot be decoded.
Clients should stop retrying those requests. Other rendering failures still return HTTP 500.

See the [owner-scoped reads specification](../../.ai/specs/2026-10-06-attachments-owner-scoped-reads.md) for the response contract and migration guidance.
