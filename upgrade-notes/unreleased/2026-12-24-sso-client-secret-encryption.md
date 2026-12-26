## SSO OIDC client secrets are encrypted at rest

Database migration required (`sso`).

- The SSO module now declares an encryption map for `sso:sso_config.client_secret_enc`. New writes store ciphertext. Existing tenants receive the map from the backfill migration.
- Rows written before the upgrade stay readable as plaintext until they are rewritten or an operator runs `yarn mercato entities rotate-encryption-key --tenant <tenantId>`.
