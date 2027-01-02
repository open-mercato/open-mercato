---
spec: .ai/specs/2027-01-02-record-access-and-authority-boundaries.md
---

## Record access and authority boundaries

No database migration. After the upgrade, run `yarn generate` in apps that build from source.

### What stops working, and for whom

**Module authors**

- **Portal live events.** A `portalBroadcast` event reaches a customer only when its payload names a recipient in `recipientUserId`, `recipientUserIds` or `portalRecipientUserIds`. Use `portalRecipientUserIds` when staff must keep receiving the event, because only the portal reads that field. For an event that is meant for every customer of the organization, declare `portalAudience: 'organization'` in `events.ts`. The server logs one warning for each event that is not delivered.
- **`customer_accounts.role.updated`** is no longer sent to the portal. Subscribers on the server still receive it.
- **`search_get`** (AI and MCP tool) answers with the record's identity, its title and subtitle, and the fields listed in `fieldPolicy.searchable`. Add the fields that the tool should return to that list. Without a list it returns only identity, title and subtitle. Fields whose names say that they hold a credential or a digest are never returned or indexed.
- **Files on staff records and customer interactions** follow the visibility of the record. Files on tasks, projects, time entries and reports need access to the project. Files on an interaction are available to the people who see that interaction in the list.

**Administrators**

- **Workflows.** Publishing, customizing or resetting a workflow that somebody else wrote needs either authorship or `workflows.definitions.grant_features`. The same permission is needed to change what a shipped workflow runs. Ask the original author to publish, or grant the permission to the people who manage shared workflows.
- **Workflow and business rule actions** stop with an error when the account they run for was deactivated, deleted or never confirmed. Give unattended workflows a declared grant instead of relying on a person's account.
- **Encryption settings.** The settings of audit tables can no longer be changed. For other entities a hash column must be one that the module declares for that field. A rule saved earlier can be kept, but not moved.
- **Custom entities.** Removing the access restriction of an entity, or deactivating or deleting a restricted entity, needs `entities.records.<entityId>.manage`.
- **Personal AI and MCP keys** end when the password of their owner changes. Create a new key afterwards. Organization API keys keep working.
- **Login tokens.** A key that holds only `auth.login_tokens.issue` can no longer sign in users who have other permissions. Give the role of the key every permission of the users it signs in.
- **Raw storage routes** (`/api/storage-providers/**`) refuse objects that belong to attachments, including the public products media partition. Use the attachments API for them. Public links that were already issued for such objects stop working. Server code that stores public files should use a namespace that is not an attachment partition.
- **Orders and payments.** A payment cannot change to a currency other than its order's, and an order cannot change its currency while it has payments in another one. To edit a payment that already differs, correct the currency of the payment or of the order first.

**Customers and portal clients**

- **Warranty claims.** `purchaseDate` and `warrantyMonths` in portal requests are still accepted, but staff only see them as an unverified note. The entitlement comes from the order line.
- **Form invitations.** One personal invitation leads to one submission. A second start resumes the first one.

**Operators**

- **Example payment providers** are no longer registered when `NODE_ENV=production`. Set `OM_ENABLE_EXAMPLE_PAYMENT_PROVIDERS=true` on demo systems that need them.
- **Dashboard AI** allows 20 prompts and 20 digests per user and minute. Adjust `RATE_LIMIT_DASHBOARDS_AI_PROMPT_*` and `RATE_LIMIT_DASHBOARDS_AI_DIGEST_*`.
- **Collaboration server.** A WebSocket message may consist of at most 16,384 fragments. Browsers stay far below that.

**Enterprise: agents** (Pre-GA)

- **Run content.** Input, output, tool payloads, errors and files of a run are visible to the caller who started it and to holders of `agent_orchestrator.trace.view_content`. Employees and caseload operators without that permission see a notice instead of the facts of a case. Grant the permission to the people who review the runs of others.
- **Re-runs, evaluation cases and exports** return `403` with `run_content_forbidden` when they would copy content that the caller may not read. Give API keys that export evaluation sets in CI the same permission.
- **Web access.** After a run read workspace data, `web_search` is refused and `web_fetch` reaches only links from earlier searches or hosts on the allowed domains list. Outside an agent run, in chat agents and MCP clients, `web_search` is refused. To keep the former behavior, set `searchAfterPrivateData` in the web search guardrails or `OM_WEB_SEARCH_AFTER_PRIVATE_DATA=true`. Search queries can then contain workspace data.
- **Agent tokens** stop working when their agent is disabled or deleted.

### After the upgrade

1. Review workflows that were published or customized by somebody other than their author, and publish them again with an authorized account if needed.
2. Review the encryption settings of audit tables that were changed in the past. Settings that an administrator switched off stay off.
3. Review open warranty claims from the portal whose purchase date or warranty months were stated by the customer.
4. Look for payments in a currency other than the currency of their order.
5. Rebuild the search entries that held fields which are now left out:

   ```bash
   yarn mercato query_index reindex --entity staff:staff_time_project
   yarn mercato query_index reindex --entity staff:staff_time_report
   yarn mercato query_index reindex --entity staff:staff_time_entry
   ```

   With fulltext search (Meilisearch), also rebuild `sales:sales_quote` through `POST /api/search/reindex` or the search settings page.

### For developers

Additive: `portalAudience` in event definitions, `portalRecipientUserIds` in event payloads, the optional `prefetch` hook of attachment access resolvers, the DI service `attachmentRawObjectGuard`, and `hashFields` in `GET /api/entities/encryption`.
