## Organization-scoped automation and workflow drafts

Run the standard database migrations before starting the updated app and workers.

- Active business rule and rule set identifiers are unique within each organization. Before reverting the indexes, resolve any duplicate identifiers across the entire tenant, including deleted rows. The older constraints require tenant-wide uniqueness.
- Existing scopes with encryption enabled gain missing field rules for assistant execution results, rule execution logs, webhook custom headers and delivery data. These migrations preserve administrator-defined rules and leave existing values in place. Keep the maps and keys on rollback so that readers can still decrypt newer records. Follow the normal data re-encryption procedure if historical rows also need protection.
- Clients should select one authorized organization for writes. Check automation accounts for the required permissions. Scheduler command triggers now require a user identity.
- Workflow editor autosave stores a personal draft. Use Save to publish edits to the live definition. The checkout demo requires a signed-in user with workflow creation and viewing permissions.
- Deploy the full-app MCP and OpenCode services together. Custom Compose configurations that share the transport key must also share its restricted group. The supplied full-app stacks use group 54817.
