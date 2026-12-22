# AI assistant deep-link conversation id is interpolated unencoded into API paths

Source: Striga finding `1f52639a-2566-4efd-9a53-e27df182ab26` (MEDIUM, CWE-20 / CWE-918).

## Reproduction

A link such as `/backend?openAiConversation=..%2F..%2Fauth%2Fusers` makes the AI assistant launcher read
`openAiConversation` from the URL and call `apiCall('/api/ai_assistant/ai/conversations/../../auth/users')`.
`fetch` normalizes the dot segments, so the victim's browser issues a same-origin GET to `/api/auth/users`
with the victim's session cookies instead of a conversation lookup. The same raw id is then handed to the
launcher chat body as `sharedConversationId` and from there to `ConversationShareDialog`, which builds
`/api/ai_assistant/ai/conversations/${conversationId}/participants` for its GET, POST and DELETE calls.

Tests (both fail on origin/main, received `/api/ai_assistant/ai/conversations/../../auth/users[...]`):

- `packages/ui/src/ai/__tests__/AiAssistantLauncher.test.tsx` → `AC-1: encodes the openAiConversation deep-link id as a single path segment`
- `packages/ui/src/ai/__tests__/ConversationShareDialog.test.tsx` → `AC-2: encodes the conversation id as a single segment of the participants path`

Recorded with: `cd packages/ui && npx jest src/ai/__tests__/AiAssistantLauncher.test.tsx src/ai/__tests__/ConversationShareDialog.test.tsx`

Expected: the id is percent-encoded into exactly one path segment (`..%2F..%2Fauth%2Fusers`), so the request
can only reach the conversation route, whose `conversationIdParamSchema` rejects it.

## Root cause

- `packages/ui/src/ai/AiAssistantLauncher.tsx:261` interpolates the query-supplied `deepLinkConversationId`
  into the path without `encodeURIComponent`.
- `packages/ui/src/ai/ConversationShareDialog.tsx:60` interpolates its `conversationId` prop (which can be the
  same deep-link value, via `LauncherChatBody` `sharedConversationId`) into `baseUrl` without encoding.

Every other client-side id interpolation in the AI UI (`conversation-store.ts`, `AiChat.tsx` agents/models,
the ai_assistant settings pages) already uses `encodeURIComponent`; these two were missed.

## Blast radius

Searched with `grep -rnE 'conversations/\$\{' packages --include='*.ts' --include='*.tsx'` and
`grep -rnE "/api/ai_assistant[^'\"]*\\\$\{" packages/ui/src packages/ai-assistant/src`, plus every
`searchParams.get(` in `packages/ui/src/ai`.

- `packages/ui/src/ai/AiAssistantLauncher.tsx:261`: affected (query param, raw). Fixed, AC-1.
- `packages/ui/src/ai/ConversationShareDialog.tsx:60` (`baseUrl`, used by GET, POST and DELETE): affected
  (receives the deep-link id through `sharedConversationId`). Fixed, AC-2.
- `ConversationShareDialog.tsx:159` `${baseUrl}/${userId}`: not affected; `userId` comes from the server's
  participant list, not from user input. Left as is.
- `packages/ui/src/ai/conversation-store.ts:154,170`: not affected, already encoded.
- `AiChat.tsx:140`, `AiPlaygroundPageClient.tsx`, `AiAgentSettingsPageClient.tsx`, `AiUsageStatsPageClient.tsx`:
  not affected, already encoded or query-string only.
- Integration specs under `packages/ai-assistant/src/modules/ai_assistant/__integration__`: test code, constant ids.

##### AC-1: Launcher deep-link id stays in its own path segment
- WHEN the URL carries `openAiConversation=../../auth/users`
- THEN the launcher requests `/api/ai_assistant/ai/conversations/..%2F..%2Fauth%2Fusers` and no other path

##### AC-2: Share dialog conversation id stays in its own path segment
- WHEN `ConversationShareDialog` opens with `conversationId="../../auth/users"`
- THEN its participants request goes to `/api/ai_assistant/ai/conversations/..%2F..%2Fauth%2Fusers/participants`

## Follow-ups
- None
