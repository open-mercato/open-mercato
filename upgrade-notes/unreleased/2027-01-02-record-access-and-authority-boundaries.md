---
pr: 15228
spec: .ai/specs/2027-01-02-record-access-and-authority-boundaries.md
---

## Record access and authority boundaries (#15228)

One database migration adds an index to `attachments`. It is built concurrently, so uploads continue while it runs. After the upgrade, run `yarn generate` in apps that build from source.

### What stops working, and for whom

**Module authors**

- **Portal live events.** A `portalBroadcast` event reaches a customer only when its payload names a recipient in `recipientUserId`, `recipientUserIds` or `portalRecipientUserIds`. Use `portalRecipientUserIds` when staff must keep receiving the event, because only the portal reads that field. For an event that is meant for every customer of the organization, declare `portalAudience: 'organization'` in `events.ts`. The portal stream no longer contains these recipient fields, nor `recipientRoleId` and `recipientRoleIds`. When an event that only the portal receives names nobody, the server logs one warning per event ID and process.
- **`customer_accounts.role.updated`** is no longer sent to the portal. Subscribers on the server still receive it.
- **Webhooks and workflow triggers** no longer run for `forms.submission.revision_appended`, which is sent on every autosave. Existing webhook subscriptions and workflow triggers on this event stop firing without an error. Move them to `forms.submission.submitted`. Webhook deliveries never contain `portalRecipientUserIds`.
- **Webhook API.** `PUT` and `DELETE /api/webhooks` answer `400` when no organization is selected. `/api/webhooks/{id}` works as before.
- **`search_get`** (AI and MCP tool) answers with the record's identity, its title and subtitle, and the fields listed in `fieldPolicy.searchable` or in the new `fieldPolicy.returnable`. Add the fields that the tool should return to `returnable`, which changes no index. Without either list it returns only identity, title and subtitle.
- **Fields whose names say that they hold a credential or a digest**, such as `api_key` or `request_digest`, are never returned or indexed. Custom fields with such names are also no longer passed to `buildSource`.
- **Files on staff records and customer interactions** follow the visibility of the record. Files on tasks, projects and reports need access to the project. Files on a time entry need the caller's own entry or `staff.timesheets.manage_all`, as well as access to the project. Files on an interaction are available to the people who see that interaction in the list, also when they are stored under the former entity ID `customers:customer_activity`.

**Administrators**

- **Workflows.** These actions on a workflow that somebody else wrote now need `workflows.definitions.grant_features`:
  - publishing it, or resetting it to the shipped version
  - deleting or disabling a version when another version or the shipped workflow runs in its place afterwards
  - creating a workflow with the ID of one that somebody else removed

  The same permission is needed to change what a shipped workflow runs. Changing what somebody else's workflow runs, also by customizing over it, stays with its author. A holder of the permission can do it only by saving the workflow with a declared grant (`grantedFeatures`) that they hold themselves. Use that way when the author has left. For a person, workflows without an author, such as older ones and seeded examples, and workflows that an API key wrote count as written by somebody else.
- **Workflow and business rule actions** stop with an error when the account they run for was deactivated, deleted or never confirmed. Runs that an API key started stop when the key was deleted or has expired, or when its creator is no longer active. Give unattended workflows a declared grant instead of relying on a person's account, above all workflows with compensation steps. Otherwise a rollback also stops when the account is gone.
- **Encryption settings.** The settings of audit tables can no longer be changed, and `decrypt-database` and `rotate-encryption-key` process the fields that the module declares for them. For other entities a hash column must be one that the module declares for that field. A rule saved earlier can be kept, but not moved.
- **Personal data of customers.** Exporting or erasing the data of a person now includes the files of their activities and interactions. When an older activity was converted to an interaction, its files follow the interaction. They stay if it is now logged on another contact. Look for files that remain from people who were erased before the upgrade (step 7 below).
- **Custom entities.** Removing the access restriction of an entity, or deactivating or deleting a restricted entity, needs `entities.records.<entityId>.manage`.
- **Personal AI and MCP keys** end when the password of their owner changes. Create a new key afterwards. Organization API keys and the key that connects the app to its MCP server keep working. Keys created before version 0.10.0 do not record whom they act as, so delete those by hand.
- **Login tokens.** A key that holds only `auth.login_tokens.issue` can no longer sign in users who have other permissions. Give the role of the key every permission of the users it signs in. A key that is bound to one organization cannot sign in users whose role has no organization limit: use a tenant-wide key, or limit the role. The server log of the `auth` module says why a request was refused. A token is also refused when its issuer was deactivated or lost the permission in the meantime. A token whose issuer is no longer known is refused. Tokens live for at most 10 minutes, so request a new one after the upgrade.
- **Raw storage routes** (`/api/storage-providers/**`) refuse objects that belong to attachments, including the public products media partition. Use the attachments API for them. Public links that the application already issued for such objects stop working. A URL signed by the storage provider itself stays valid until it expires, and caches in front of the application may need to be purged. Server code that stores public files should use a namespace that is not an attachment partition. The partition codes `uploads` and `storage` are reserved, so creating one answers `409`. If a partition with one of these codes already exists, the raw storage routes refuse every object under it, so look for them before the upgrade (step 6 below).
- **Orders and payments.** A payment and each of its allocations must use the currency of the order they name. An order cannot change its currency, or get an earlier one back through undo, while it has payments or allocations in another one. A payment that already differs can still be edited as long as its order and currency stay the same, but it cannot be restored after it was deleted on its own. Undoing the deletion of an order brings its payments back as they were. When a payment moves to another order, its automatic allocation moves with it.

**Customers and portal clients**

- **Warranty claims.** `purchaseDate` and `warrantyMonths` in portal requests are still accepted, but staff only see them as an unverified note. The entitlement comes from the order line. For a claim line that is linked to an order line, the product name and SKU also come from there, and what the customer stated instead is kept in the same note.
- **Form invitations.** One personal invitation leads to one submission. A second start resumes the first one. Saving answers and uploading files are refused as soon as the invitation is revoked or expired: with `401`, or with `410` when that happens during the request.

**Operators**

- **Example payment providers** are no longer registered when `NODE_ENV=production`. The demo payments page and the integrations list then leave them out. Set `OM_ENABLE_EXAMPLE_PAYMENT_PROVIDERS=true` on demo systems that need them. A process without `NODE_ENV` counts as non-production.
- **Dashboard AI** allows 20 prompts and 20 digests per user and minute, counted across the sessions and API keys of that user. A prompt above the limit gets `429` with a message. A digest above the limit is left out of the answer. Adjust `RATE_LIMIT_DASHBOARDS_AI_PROMPT_*` and `RATE_LIMIT_DASHBOARDS_AI_DIGEST_*`.
- **Collaboration server.** A WebSocket message may consist of at most 16,384 fragments. Browsers stay far below that.

**Enterprise: agents** (Pre-GA)

- **Run content.** Input, output, tool payloads, errors and files of a run are visible to the caller who started it and to holders of `agent_orchestrator.trace.view_content`. Employees and caseload operators without that permission see a notice instead of the facts of a case. Grant the permission to the people who review the runs of others. Two things are visible without it: a result that an agent returned to a workflow is data of that workflow run and follows `workflows.instances.view`, and people with `agent_orchestrator.eval.manage` see the verdicts of their checks on other people's runs.
- **Process executions.** The input of an execution is visible to the person or API key that started it by hand and to holders of `agent_orchestrator.trace.view_content`. Without that permission the KPI page of a process leaves out the reasons of corrections.
- **Re-runs, evaluation cases, imports and exports** return `403` with `run_content_forbidden` when they would copy content that the caller may not read. Give API keys that export or import evaluation sets in CI the same permission.
- **Web access.** After a run read workspace data, `web_search` is refused and `web_fetch` reaches only links from earlier searches or hosts on the allowed domains list. The limit on `web_fetch` applies from the start when the input came from a workflow, an API key, another agent, a chat, an evaluation or a re-run. Outside an agent run, in chat agents and MCP clients, `web_search` is refused. What to do:
  - Write agents so that they search first and read records afterwards.
  - Add the hosts that agents must always reach to the allowed domains list. This is the only way to restore `web_fetch`.
  - To allow searches after workspace data was read, set `searchAfterPrivateData` in the web search guardrails or `OM_WEB_SEARCH_AFTER_PRIVATE_DATA=true`. Search queries can then contain workspace data.
  - Put into the input of a run only what may be sent to the search provider. The company research example no longer sends the annual revenue.
- **Agent tokens** stop working when their agent is disabled or deleted, or when the user of the agent is deleted. To stop a client, revoke its grant or delete the user of the agent.
- **Browser events** of the agents module carry only identifiers and metadata. Browser code that read other fields, such as `subject` of `agent_orchestrator.proposal.created`, has to load them through the API. Subscribers on the server still get the full payload.

### After the upgrade

1. Review workflows that were published or customized by somebody other than their author, and publish them again with an authorized account if needed.
2. Find tenants in which audit encryption was switched off. It stays off until an administrator runs the upgrade action "Restore audit encryption" there. Entries that were written unencrypted in the meantime stay as they are.

   ```sql
   SELECT entity_id, tenant_id, organization_id FROM encryption_maps
   WHERE entity_id LIKE 'audit_logs:%' AND is_active = false AND deleted_at IS NULL;
   ```

   Start the action from the upgrade banner, or with the command below. Both need the `upgrade_actions` module and `UPGRADE_ACTIONS_ENABLED=true`.

   ```bash
   yarn mercato upgrade_actions actions up --tenant <uuid> --organization <uuid> \
     --action audit_logs.restore-encryption --version 0.12.0 --allow-tenant-wide
   ```

   Also compare the stored hash columns with the `encryption.ts` file of the module that owns the entity:

   ```sql
   SELECT m.entity_id, m.tenant_id, m.organization_id, r->>'field' AS field, r->>'hashField' AS hash_field
   FROM encryption_maps m
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(m.fields_json) = 'array' THEN m.fields_json ELSE '[]'::jsonb END) r
   WHERE m.deleted_at IS NULL AND coalesce(r->>'hashField', '') <> '';
   ```
3. Review open warranty claims from the portal whose purchase date or warranty months were stated by the customer.
4. Look for payments in a currency other than the currency of their order.
5. Rebuild the search entries that held fields which are now left out:

   ```bash
   yarn mercato query_index reindex --entity staff:staff_time_project
   yarn mercato query_index reindex --entity staff:staff_time_report
   yarn mercato query_index reindex --entity staff:staff_time_entry
   ```

   Do the same for every entity with a custom field whose name says that it holds a credential or a digest. With fulltext search (Meilisearch), also rebuild `sales:sales_quote` and those entities through `POST /api/search/reindex` or the search settings page. With vector search, rebuild the vector index of those entities there as well.
6. Look for attachment partitions whose code is now reserved. Move files that the raw storage routes must serve out of these two namespaces.

   ```sql
   SELECT id, tenant_id, code FROM attachment_partitions WHERE lower(code) IN ('uploads', 'storage');
   ```
7. Look for files whose activity or interaction no longer exists. They can belong to people who were erased before the upgrade, or to entries that were deleted one by one. Review them first. The application refuses to open or delete a file whose record is gone, so delete them with `yarn mercato attachments delete --ids <id1>,<id2>`. That cannot be undone.

   ```sql
   SELECT a.id, a.tenant_id, a.organization_id, a.entity_id, a.record_id, a.created_at
   FROM attachments a
   WHERE a.entity_id IN ('customers:customer_activity', 'customers:customer_interaction')
     AND NOT EXISTS (SELECT 1 FROM customer_activities c WHERE c.id::text = a.record_id)
     AND NOT EXISTS (SELECT 1 FROM customer_interactions i WHERE i.id::text = a.record_id);
   ```

### For developers

- Commands that return a secret or a decrypted record should implement the new optional hook `toRecoveryResult(result)` on `CommandHandler`. It decides which part of the result the command bus keeps for write recovery. Commands without it behave as before.
- Repeating `api_keys.keys.create`, `api_keys.personal_keys.create`, `webhooks.webhooks.create` or `webhooks.webhooks.update` with an `operationId` that already completed returns the result without the secret and without the webhook record. Only the first call returns them.
- `createSessionApiKey` accepts an optional `ownerSessionId`. `POST /api/ai_assistant/session-key` uses it and answers `401` when the session of the caller has ended.

Also additive: `fieldPolicy.returnable` in search configurations, `portalAudience` in event definitions, `portalRecipientUserIds` in event payloads, the optional `prefetch` hook of attachment access resolvers, the DI service `attachmentRawObjectGuard`, `hashFields` in `GET /api/entities/encryption`, and `subjectRef` in `GET /api/agent_orchestrator/proposals`.

Enterprise, Pre-GA: `buildEvalReport` requires the option `viewer`, and `mintAgentTokenForGrant` is asynchronous and takes the entity manager first.
