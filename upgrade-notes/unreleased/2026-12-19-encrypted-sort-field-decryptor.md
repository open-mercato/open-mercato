---
pr: 13368
---

## Custom wrappers around the encryption service and encrypted list sorting (#13368)

No database migration. Nothing to do unless your app replaces the `tenantEncryptionService` DI service with its own `Proxy` or wrapper.

- Sorting a list by an encrypted column now opens the sort values through the new internal `TenantDataEncryptionService.createFieldDecryptor()` instead of one `decryptEntityPayload()` call per row. The rows of the returned page still go through `decryptEntityPayload()`.
- A subclass that overrides `decryptEntityPayload` or `getDek`, a patched prototype, and a replacement service without `createFieldDecryptor` keep receiving every row as before.
- **Action for a `Proxy` that intercepts `decryptEntityPayload`** (for example to audit, limit or refuse decrypts) and passes other members through: it no longer sees the sort values. Return `undefined` for `createFieldDecryptor` to get every row again, or forward it with the same rules.
- The sort scan resolves the encryption policy and keys once per tenant and organization. A key store outage that starts during a scan may therefore not fail that scan; rows that need another key, and the rows of the page, are still read with freshly resolved keys.
