## Review queued CRM changes before resuming agents (#14569)

Deploy the app, MCP server and queue workers together. Regenerate the module registries and rebuild packages. This change needs no database migration. Keep existing clients on their configured mutation mode.

- Request a new preview for outstanding deal stage changes. The approval now covers the resolved stage and default probability. Existing approvals without this evidence cannot be confirmed.
- Review already queued follow-ups against recent replies and provider delivery records. New agent-approved emails and retries carry a reply cutoff. Previous queue entries lack it. Verify any uncertain provider result before resending.
- Route agent email and commercial Inbox Ops proposals through human approval, including in direct mode. Send orders without explicit customer acceptance and changes to unversioned lines or shipments to a Sales operator.
- Give polling workers the same scoped API key used to queue each proposal. Keep a separate approver account. Check the [CRM operator guide](../../apps/docs/docs/framework/ai-assistant/crm-agent-workflows.mdx) before enabling replay or switching credentials.
