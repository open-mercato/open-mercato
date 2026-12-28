# AI conversation routes return raw internal error messages to the client

## Reproduction
Test: `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/__tests__/internal-error-response.test.ts`.
The conversation storage is mocked to reject with a driver-style error whose message contains a SQL fragment, a table name and a tenant id. Each conversation handler is then called as an authenticated caller with `ai_assistant.view`.

Recorded command: `cd packages/ai-assistant && npx jest src/modules/ai_assistant/api/ai/conversations/__tests__/internal-error-response.test.ts`

What happens: all six handlers answer `500 { error: "<raw error.message>", code: "internal_error" }`, so the SQL fragment, the table name and the tenant id reach the caller (CWE-209). Nothing is sent to the telemetry backend; only `logger.error` runs.
What should happen: a generic 500 message and `reportError` with a stable `ai_assistant.*` code, as the sibling participants routes and the conversation runs route already do for the message.

## Root cause
The unexpected-error branch of each catch passes `error instanceof Error ? error.message : '<fallback>'` to `jsonError(500, ...)`, so the fallback is only used for non-Error throws:
- `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/route.ts` GET (line 183) and POST (line 246)
- `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/import/route.ts` POST (line 121)
- `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/[conversationId]/route.ts` GET (236), PATCH (291), DELETE (329)

The same catches call `logger.error` but not `reportError`, which the repo's error-reporting rule requires for a catch that returns a fallback.

The domain errors handled before that branch (`AiChatConversationOrgNotFoundError`, `AiChatConversationAccessError`) carry messages written for the caller and are not changed.

## Blast radius
Searched with `grep -rn -B3 "instanceof Error ? \(error\|err\)\.message" packages/ai-assistant/src/modules/ai_assistant/api` and read every catch under `api/ai/conversations/`.

- `api/ai/conversations/route.ts` GET, POST: affected, fixed here (AC-1, AC-2).
- `api/ai/conversations/import/route.ts` POST: affected, fixed here (AC-3).
- `api/ai/conversations/[conversationId]/route.ts` GET, PATCH, DELETE: affected, fixed here (AC-4..AC-6).
- `api/ai/conversations/[conversationId]/runs/route.ts`: not affected, returns a fixed message (it logs but does not call `reportError`; left alone, separate concern).
- `api/ai/conversations/[conversationId]/participants/route.ts` and `participants/[userId]/route.ts`: not affected for the message (generic `Internal server error.`); their 500 catches do not call `reportError`. Not touched because open PR #13183 edits these files.
- Same cause elsewhere in the module, not fixed here (different endpoints, own follow-up): `api/ai/agents/[agentId]/mutation-policy/route.ts` (241, 325, 379), `api/ai/agents/[agentId]/prompt-override/route.ts` (223, 306), `api/ai/agents/[agentId]/loop-override/route.ts` (242, 322, 387), `api/ai/actions/[id]/route.ts` (158), `api/ai/actions/[id]/cancel/route.ts` (247), `api/ai/actions/[id]/confirm/route.ts` (246), `api/ai/chat/route.ts` (775), `api/ai/run-object/route.ts` (412), `api/chat/route.ts` (399, streamed error event).

##### AC-1: Listing conversations hides internal failures
- WHEN `GET /api/ai_assistant/ai/conversations` fails with an unexpected error
- THEN the response is `500` with code `internal_error` and a generic message without the error text, and the error is reported with code `ai_assistant.conversation_list_failed`

##### AC-2: Creating a conversation hides internal failures
- WHEN `POST /api/ai_assistant/ai/conversations` fails with an unexpected error
- THEN the response is a generic `500` `internal_error`, and the error is reported with code `ai_assistant.conversation_create_failed`

##### AC-3: Importing a conversation hides internal failures
- WHEN `POST /api/ai_assistant/ai/conversations/import` fails with an unexpected error
- THEN the response is a generic `500` `internal_error`, and the error is reported with code `ai_assistant.conversation_import_failed`

##### AC-4: Loading a conversation hides internal failures
- WHEN `GET /api/ai_assistant/ai/conversations/:id` fails with an unexpected error
- THEN the response is a generic `500` `internal_error`, and the error is reported with code `ai_assistant.conversation_load_failed`

##### AC-5: Updating a conversation hides internal failures
- WHEN `PATCH /api/ai_assistant/ai/conversations/:id` fails with an unexpected error
- THEN the response is a generic `500` `internal_error`, and the error is reported with code `ai_assistant.conversation_update_failed`

##### AC-6: Deleting a conversation hides internal failures
- WHEN `DELETE /api/ai_assistant/ai/conversations/:id` fails with an unexpected error
- THEN the response is a generic `500` `internal_error`, and the error is reported with code `ai_assistant.conversation_delete_failed`

## Follow-ups
- Other ai_assistant API routes return raw `error.message` in 500 responses (agents overrides, actions, chat, run-object, legacy chat): https://github.com/open-mercato/open-mercato/issues/13197
