# Sharing or unsharing an AI conversation pushes its ids to every staff user in the organization

## Reproduction
Test: `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/[conversationId]/participants/__tests__/share-event-audience.test.ts`

Recorded with `repro`:
`cd packages/ai-assistant && npx jest 'src/modules/ai_assistant/api/ai/conversations/\[conversationId\]/participants/__tests__/share-event-audience.test.ts'`

The test calls `POST /api/ai/conversations/{id}/participants` and `DELETE /api/ai/conversations/{id}/participants/{userId}` and inspects the payload handed to `emitAiAssistantEvent`. Both events are declared `clientBroadcast: true`, so the DOM Event Bridge (`packages/events/src/modules/events/api/stream/route.ts`, `normalizeAudience` + `matchesAudience`) delivers them to every SSE connection whose audience matches. The payloads carry only `tenantId`/`organizationId` as audience keys and no `recipientUserIds`, so every authenticated staff user in the organization receives `conversationId`, `ownerUserId`, `participantUserId` and `role`.

Expected: the payload names its recipients (`recipientUserIds`) so the bridge delivers it only to the user who shared/unshared and the participant concerned. Actual: `recipientUserIds` is undefined; both tests fail.

Covers Striga findings 3c1102f2-bb4c-4abc-8ab0-4df79dbf3e84 and 33f51ae9-4376-4479-b513-1cca131436b2 (same root cause).

## Root cause
- `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/[conversationId]/participants/route.ts` (POST, emit of `ai_assistant.conversation.shared`) and
- `packages/ai-assistant/src/modules/ai_assistant/api/ai/conversations/[conversationId]/participants/[userId]/route.ts` (DELETE, emit of `ai_assistant.conversation.unshared`)

emit a client-broadcast event about a private, per-user resource without recipient scoping. The bridge's only per-user filter is `recipientUserId`/`recipientUserIds` in the payload; without it the audience falls back to tenant + organization. The events were introduced with sharing in f8316a8fc2 (#2023) without that scoping. No browser code subscribes to either event today (`git grep "conversation.shared\|conversation.unshared"` finds only the emitters, `events.ts` and the server-side notification subscriber), so narrowing the audience changes no UI behaviour.

## Blast radius
Searched: `git grep -n "conversation.shared\|conversation.unshared"`; `git grep -n -B6 "clientBroadcast: true" -- 'packages/*/src/modules/*/events.ts'` (all client-broadcast events) and spot-checked emitters of user-private events.

- `ai_assistant.conversation.shared` (participants POST): affected. Fixed here (AC-1).
- `ai_assistant.conversation.unshared` (participants/[userId] DELETE): affected, same payload shape and cause. Fixed here (AC-2).
- `messages.message.*`: not affected; emitter passes `recipientUserIds` (asserted by `TC-MSG-012`). This is the pattern the fix follows.
- `customers.email.visibility_changed` (`customers/api/interactions/[id]/visibility/route.ts`) and `customers.email.linked` (`customers/lib/link-channel-message-handler.ts`): possibly affected; they broadcast private-email interaction ids and author user ids organization-wide, but the person-detail UI may rely on the org-wide refresh signal. Different module and a design decision: follow-up.
- Other client-broadcast events (CRUD/lifecycle of shared records such as catalog, sales, progress, workflows): not affected in the same way; their subjects are organization-visible records by design. Not individually audited: covered by the same follow-up.

##### AC-1: Conversation-shared event reaches only the users involved
- WHEN a user shares a conversation with another staff user
- THEN the emitted `ai_assistant.conversation.shared` payload carries `recipientUserIds` containing exactly the sharing user and the new participant, so other staff in the organization do not receive it over SSE

##### AC-2: Conversation-unshared event reaches only the users involved
- WHEN a user revokes a participant from a conversation
- THEN the emitted `ai_assistant.conversation.unshared` payload carries `recipientUserIds` containing exactly the revoking user and the removed participant

## Follow-ups
- Audit remaining `clientBroadcast: true` events for user-private payloads without recipient scoping, starting with `customers.email.visibility_changed` and `customers.email.linked`: https://github.com/open-mercato/open-mercato/issues/13181
