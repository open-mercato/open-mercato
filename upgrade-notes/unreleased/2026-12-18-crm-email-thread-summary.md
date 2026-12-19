---
pr: 13163
spec: .ai/specs/2026-12-18-crm-email-thread-summary.md
---

## CRM: AI summary and sentiment of an email thread — new feature `customers.email.summarize`, granted to `employee` (#13163)

**Read this before running `yarn mercato auth sync-role-acls`.** The new feature
`customers.email.summarize` lets a user send the text of an email thread they can read to the tenant's
configured LLM provider with one click ("Summarize" on an email row of the CRM activity timeline). It is
part of the default `employee` role, so the sync command grants it to `employee` in existing tenants as
well; `admin` already holds `customers.*`. An administrator who does not want email text sent to the LLM
provider removes the feature from the role. Nothing is sent in a tenant without a configured provider,
and nothing runs in the background. Email text can already reach the LLM through the customers AI tools;
this adds a one-click path, not a new kind of data flow.

Database migrations (additive): two new tables, `customer_email_thread_summaries` (the stored
summaries; `summary` is encrypted) and `customer_email_thread_summary_epochs` (one counter row per
tenant), plus an encryption-map backfill for `customers:customer_email_thread_summary` so tenants with
encryption enabled store the summary encrypted from the first write.

**Additive changes only** (`BACKWARD_COMPATIBILITY.md` §2, §4, §7, §8, §9, §10, §12):

- API: `POST /api/customers/interactions/{id}/thread-summary` (get or generate; session only, API keys
  get 403).
- ACL feature `customers.email.summarize` (depends on `customers.interactions.view`). Reading a stored
  summary needs only `customers.interactions.view` and the same record and email-visibility checks as
  the timeline; generating one needs the new feature.
- AI agent `customers.email_thread_summarizer` (object mode, tool-less, read-only). Object-mode agents
  that declare a structured `output` are no longer listed in the AI assistant launcher: the chat
  transport refuses them. This also hides the existing `workflows.workflow_author`, which the launcher
  listed but could not chat with. An object-mode agent without `output` stays listed.
- DI keys `messageThreadReader` (messages) and `aiAgentObjectRunner` (implemented by ai_assistant), and
  the shared port at the new import path `@open-mercato/shared/lib/ai/agent-object-runner`.

**GDPR.** Summaries are a cache derived from email. Any subject erasure that touches CRM, message or
channel records deletes every stored summary in the request scope (organization or tenant); they are
generated again on demand. The erasure preview lists the class `customers.email_thread_summaries` as
`zero_match` because its row count is deliberately kept out of the plan digest; the purge still runs
and the erased row count is shown in the per-table breakdown. A person's subject export includes that
person's stored summaries (`email_thread_summaries`).

**Rate limit.** Generation is limited per user within a tenant (default 10 per minute for each user;
there is no tenant-wide ceiling). Tune it with `RATE_LIMIT_CRM_EMAIL_SUMMARY_POINTS` and
`RATE_LIMIT_CRM_EMAIL_SUMMARY_DURATION`.
