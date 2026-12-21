---
spec: .ai/specs/2026-10-22-crm-classification.md
---

## CRM relationship health (#7700)

**Additive (`customers`).** People and companies gain an optional relationship-health classification, `relationshipHealth`. Its values come from a new built-in dictionary (Settings → Relationship health) seeded with `healthy`, `monitor` and `at_risk`. Spec: `.ai/specs/2026-10-22-crm-classification.md`, section "Health slice implementation contract".

**Action:**

1. Run `yarn db:migrate`.
2. Run the upgrade action `customers.seed-relationship-health` once from each **root** organization.
3. If tenant data encryption is enabled, make sure a lookup pepper is configured (see below), then run `yarn mercato customers lookup-hashes:backfill`.
4. If tenant data encryption is enabled, run the tenant-wide upgrade action `customers.encrypt-legacy-relationship-health` once per tenant (see "Legacy custom field encryption" below).

- **Migration.** `Migration20261218161106_customers_relationship_health` adds:
  - two nullable columns to `customer_entities`: `relationship_health` (`text`) and `relationship_health_hash` (`text`, internal);
  - the index `customer_entities_relationship_health_hash_idx` on `(tenant_id, organization_id, relationship_health_hash)`;
  - the rule `relationship_health` with `hashField: relationship_health_hash`, appended to every non-deleted `customers:customer_entity` encryption map that does not have it yet. A (tenant, organization) scope that already has other active encryption maps, but no `customers:customer_entity` map and no tenant-wide or global one to inherit, gets a new map with this rule. Scopes without any active encryption map (encryption disabled) are skipped.

  `down()` is forward-only: it keeps the columns, the index and the map rule.
- **Lookup pepper.** The `relationshipHealth` query parameter and the advanced-filter operators `is`, `is_not`, `is_any_of` and `is_none_of` match through the lookup hash. `is_empty` and `is_not_empty` test the stored value directly and need no pepper. Configure `LOOKUP_HASH_PEPPER`, or rely on `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` / `TENANT_DATA_ENCRYPTION_KEY`. The pepper is missing only when encryption keys come solely from KMS or Vault. In that case:
  - encrypted health values store no hash;
  - the hash-based filters answer `400` with `customers.errors.relationship_health_filter_unavailable`; `is_empty` and `is_not_empty` keep working.

  After configuring a pepper, run `yarn mercato customers lookup-hashes:backfill` to fill the missing hashes. With tenant data encryption disabled, filters work without a pepper. Every health write recomputes the hash in both storage modes, so switching a tenant's encryption map on or off never leaves a stale hash.
- **Default vocabulary.** New tenants get the three defaults at their initial organization during setup. For existing tenants, run `customers.seed-relationship-health` from each root organization. Its behaviour matches `customers.seed-deal-types`:
  - child organizations inherit their root's entries;
  - a root that already has `relationship_health` entries, or a kind setting, keeps them unchanged.

  Upgrade actions need the optional `upgrade_actions` module (`@open-mercato/upgrade-actions`) and `UPGRADE_ACTIONS_ENABLED`. Without them, add the entries in Settings → Relationship health at each root organization.
- **New optional fields and parameters.**
  - `POST` / `PUT /api/customers/people` and `/api/customers/companies` accept `relationshipHealth`:
    - absent keeps the value;
    - `null` or blank clears it;
    - longer than 150 characters answers `400`;
    - any other token is accepted, so historical values keep working.
  - `GET /api/customers/people` and `/api/customers/companies` items add `relationship_health`. Detail responses add `person.relationshipHealth` and `company.relationshipHealth`. The hash is never returned.
  - Both lists accept the `relationshipHealth` query parameter, which matches exactly but case-insensitively.
  - Both lists accept advanced-filter rules on `relationship_health` with `is`, `is_not`, `is_any_of`, `is_none_of`, `is_empty` and `is_not_empty`. `is_not` and `is_none_of` exclude records without health. Any other operator answers `400` with `customers.errors.relationship_health_filter_operator`.
  - A value rule whose operand is not text, is longer than 150 characters, or has no non-blank value answers `400` with `customers.errors.relationship_health_filter_value`, instead of being dropped. Blank entries in an `is_any_of` or `is_none_of` list are ignored.
- **Company custom field `relationship_health` is bridged, not removed.** The seeded company custom field keeps its definition, options and API keys:
  - Sending `relationshipHealth` wins. When the value is one of the custom field's options, it also updates the custom field; `null` clears it.
  - Sending only the custom field (`cf_relationship_health`, `cf:relationship_health`, `customValues` or `customFields`) with a **changed** value updates `relationshipHealth` too. Today's select validation still rejects values outside the options.
  - Re-sending the custom-field value you read is a no-op for `relationshipHealth`. A client that round-trips the whole custom-field map therefore cannot overwrite a newer native value.
  - A changed custom-field value that cannot be a `relationshipHealth` token (not text, a non-empty array, or longer than 150 characters) is validated and written to the custom field as today, and leaves `relationshipHealth` unchanged.

  First-party company forms show one health control and no longer submit the custom field. The entities admin and API clients still see it.
- **Legacy custom field encryption.** The company custom field `relationship_health` is now declared with `encrypted: true`, so new tenants store its values encrypted, like the native column. The customers stress-test seed also encrypts it, together with any other custom field whose definition is encrypted. Existing tenants keep their definitions until the tenant-wide upgrade action `customers.encrypt-legacy-relationship-health` runs. The action:
  - locks every `relationship_health` definition of `customers:customer_company_profile` and `customers:customer_entity` in the tenant, then sets its Encrypted flag. This includes organization-level overrides and inactive definitions, and keeps edits made concurrently to the definitions;
  - re-encrypts stored plaintext values that an **active** definition covers, in pages of 500, whatever column they were stored in (text, multiline, number or boolean). It skips values that are already encrypted, and changes no values when tenant data encryption is disabled or the tenant has no key;
  - does not overwrite a value another writer changed during the run. It reads and seals the latest value instead, up to three times per value;
  - after commit, clears the custom-field definition cache, re-encrypts once more any plaintext value written before the cache was cleared, and refreshes the query index for every re-encrypted record. Above 500 records it queues a reindex of each affected entity type and organization instead. A record whose index refresh fails reports a `customers.relationship_health_index_refresh_failed` telemetry event and also falls back to that queued reindex.

  It is idempotent, and it needs the post-commit hook of the upgrade runner. The bundled runner always provides it; a runner without one makes the action fail before it changes anything. Two limits remain:
  - A plaintext write that lands after the post-commit pass but was prepared with the old, cached definition stays plaintext. Such values are still read correctly, and the next save encrypts them.
  - Values covered only by an inactive definition stay plaintext and readable. Encrypting them while the definition is inactive would make them unreadable, because reads only use active definitions. After you reactivate such a definition, the next save of each value encrypts it. To encrypt them all at once, run the action again from another organization of the tenant: its ledger is per organization.

  When a post-commit step fails, the action is recorded as completed, but the run reports a post-commit error and a `customers.relationship_health_encryption_refresh_failed` telemetry event. The remaining steps still run. Rebuild the index with `yarn mercato query_index reindex --entity customers:customer_company_profile --tenant <uuid> --force`, and the same for `customers:customer_entity`. Run it from the upgrade-actions admin page as a superadmin, or with `yarn mercato upgrade_actions actions up --tenant <uuid> --organization <uuid> --action customers.encrypt-legacy-relationship-health --version 0.12.0 --allow-tenant-wide`. A bulk `up` skips tenant-wide actions and names them. Encrypted values can no longer be matched by advanced-filter rules or equality filters on `cf_relationship_health`; filter on the native `relationship_health` field instead.
- **Query index: custom fields named like a column (`@open-mercato/core`).** When an index document had no `cf:<key>` value, list projections, sorts and `not_ilike` filters fell back to the bare `<key>`. If a native column had the same name, they returned that column's value. They now never fall back to a key that is a column of the queried table or of a custom-field source table. As a result, `cf_relationship_health` always reports the legacy custom field, never the new `relationship_health` column. Any other tenant custom field that shares a column's name now returns its own value, or `null` when unset, instead of the column's value.
- **New optional `CrudForm` group prop (`@open-mercato/ui`).** `CrudFormGroup.hiddenCustomFieldKeys?: readonly string[]` lists custom-field keys that a `kind: 'customFields'` group does not render. It also skips their defaults and validation on submit. It defaults to hiding nothing, so existing forms are unchanged. The company forms use it to hide the legacy `relationship_health` control; the definition stays installed and API-addressable. A form with an accepted section policy ignores it, because the policy's custom-field ownership decides what each section renders.
- **New optional `CustomDataSection` prop (`@open-mercato/ui`).** `CustomDataSectionProps.loadFieldsKey?: string` names a custom `loadFields` result in the query cache, so a section that loads a filtered field set never shares a cache entry with the default loader for the same entities. When it is unset the query key is unchanged. The company detail page uses it with a loader that hides the legacy `relationship_health` field.
- **Legacy-only values.** Companies whose health exists only in the custom field show it as "Not reconciled". A user can promote it ("Use this value") or clear it ("Clear legacy value") per company. A legacy value that cannot become a native token (several selected options, or longer than 150 characters) is shown with only the clear action. The health filter matches only the native value. Bulk reconciliation of legacy values arrives in a later release.
- **Reserved dictionary kind.** The stored and route kind `relationship_health` now belongs to the platform and is hidden from tag-category dialogs. The hyphenated custom kind `relationship-health` is not reserved: existing dictionaries of that kind keep working unchanged. **An extension that stored its own data under `relationship_health` must move it to its own kind before upgrading.**
- **Rollback.** Roll back with a compatibility release that keeps the custom-field bridge. Reverting below this release is unsupported while third-party clients can still write the custom field: without the bridge, legacy edits and clears would diverge from `relationshipHealth`. The columns, the map rule, the seeded entries and the kind setting can stay.
