## Organization-scoped automation and workflow drafts

Run the standard database migrations before starting the updated app and workers.

- Active business rule and rule set identifiers are unique within each organization. Before reverting the indexes, resolve any duplicate identifiers across the entire tenant, including deleted rows. The older constraints require tenant-wide uniqueness.
- Existing scopes with encryption enabled gain missing field rules for assistant execution results, rule execution logs, webhook custom headers and delivery data. These migrations preserve administrator-defined rules and leave existing values in place. Keep the maps and keys on rollback so that readers can still decrypt newer records. Follow the normal data re-encryption procedure if historical rows also need protection.
- Clients should select one authorized organization for writes. Check automation accounts for the required permissions. Scheduler command triggers now require a user identity.
- Workflow editor autosave stores a personal draft. Use Save to publish edits to the live definition. The checkout demo requires a signed-in user with workflow creation and viewing permissions.
- Update the app and event workers together and regenerate the module registry. Source webhooks queue an ingestion reference. Server subscribers still receive the original payload, resolved within the emitting tenant and organization when each subscriber runs. Drain queued source events before the ingestion retention window elapses. Existing adapter deliveries keep their original format.
- Delivery and ingestion payload retention leaves deduplication receipts in place indefinitely because the receipt carries no verified expiry. Allow for one receipt per unique delivery and monitor table growth. The retention worker also clears previous signing secrets after the rotation grace period.
- Deploy the full-app MCP and OpenCode services together. Custom Compose configurations that share the transport key must also share its restricted group. The supplied full-app stacks use group 54817.
