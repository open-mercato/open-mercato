---
spec: .ai/specs/2026-10-22-crm-company-identifiers.md
---

## CRM company identifiers (#7700)

Run `yarn db:migrate` to install `customer_company_identifiers`, its indexes and encryption maps. Deploy the new release to every app and worker that writes company VAT IDs. Drain all old writers and in-flight writes before starting the one-time upgrade. A later write from an older release can leave a stale or missing primary that digest repair cannot reconstruct. Then run the forward-only `customers.backfill-company-identifiers` upgrade once per organization. The optional [upgrade actions module](../../apps/docs/docs/framework/modules/configs.mdx) must be enabled for this step.

```bash
yarn mercato upgrade_actions actions up --tenant TENANT_UUID --organization ORG_UUID --action customers.backfill-company-identifiers --version 0.11.0
```

The upgrade copies each existing company VAT ID exactly into its primary `generic_tax` identifier without inferring a country. The company API keeps `taxId` as a mirror of the primary identifier. Address tax IDs and custom fields stay separate. Resolve any conflicting primary or secondary identifier before retrying a failed upgrade.

If someone restored a deleted company before the upgrade, the new primary identifier may be newer than that restore. Redoing the old deletion then returns HTTP 409 to protect the new row. Review the current company and its identifiers before starting a new deletion.

Company creation accepts an optional `identifiers` array. Use `/api/customers/company-identifiers` for subsequent edits and `POST /api/customers/company-identifiers/duplicates` to preview accessible matches. Extensions can register versioned types through `registerCompanyIdentifierType` from `@open-mercato/core/modules/customers/lib/companyIdentifierTypes`.

### Enabling or rotating the lookup key

The upgrade ledger runs once. Company identifier hashes use organization-specific input outside the general `entities rehash-lookups` command. When enabling keyed lookups or rotating the effective lookup key, run the following additional step for every affected organization after all writers use the new key. Follow the [lookup pepper rotation procedure](../../apps/docs/docs/user-guide/encryption.mdx#rotating-the-lookup-hash-pepper) and keep `LOOKUP_HASH_OLD_PEPPER` available for reads until verification. The repair can also recover stale hashes after the old pepper has been retired, provided the stored identifiers can still be decrypted.

Use an authorized operator shell in the matching release checkout. Prepare it with `yarn install --immutable`, `yarn build:packages`, `yarn generate` and a second `yarn build:packages` to compile the generated registry. The script reads `apps/mercato/.env` and the process environment. Supply secrets through the deployment configuration. Preview with the active tenant and organization UUIDs.

```bash
node apps/mercato/scripts/backfill-company-identifier-digests.mjs --tenant TENANT_UUID --org ORG_UUID
```

Review `scanned` and `changed`, then repeat with `--apply`. Schedule the write during a quiet period because it locks company rows until the organization transaction commits. Run the preview again and confirm `changed` is zero. This step only updates absent or stale `value_hash` fields on active identifiers of live companies. It preserves stored values, normalization versions, verification and edit timestamps. Missing active lookup keys, unreadable identifier values or conflicting writes abort the operation. Correct the cause and retry with the same scope.

For rollback, pause company VAT and identifier writes, drain the newer writers and retain the table and encryption maps. Keep these writes paused until the bridge is restored and the primary values have been reconciled. Older versions do not maintain the mirror and cannot physically delete companies that have identifier rows.
