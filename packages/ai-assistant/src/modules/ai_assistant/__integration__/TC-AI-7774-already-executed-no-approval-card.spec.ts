import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-AI-7774: When a mutation tool returns `status: "already-executed"` with
 * `approvalCardShown: false`, the AI chat panel renders the assistant's
 * already-applied reply and does NOT render a second approval card (#7774).
 */
test.describe('TC-AI-7774: AI chat already-executed tool result renders no approval card', () => {
  test('surfaces already-applied reply with no approval card when tool returns already-executed', async ({
    page,
  }) => {
    const fakeActionId = '00000000-0000-4000-8000-000000007774'

    await login(page, 'admin')

    await page.route('**/api/ai_assistant/ai/agents', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          agents: [
            {
              id: 'ai_assistant.qa_7774_agent',
              moduleId: 'ai_assistant',
              label: 'QA Mutation Assistant',
              description: 'Regression fixture for already-executed mutation replies.',
              executionMode: 'chat',
              mutationPolicy: 'confirm-required',
              allowedTools: ['ai_assistant.qa_update_item'],
              requiredFeatures: ['ai_assistant.view'],
              acceptedMediaTypes: [],
              hasOutputSchema: false,
            },
          ],
          total: 1,
        }),
      })
    })

    const sseBody = [
      `data: ${JSON.stringify({ type: 'start', messageId: 'msg-7774' })}\n\n`,
      `data: ${JSON.stringify({
        type: 'tool-input-available',
        toolCallId: 'tc-7774',
        toolName: 'ai_assistant__qa_update_item',
        input: { recordId: 'item-1', title: 'QA7774 Alpha v1' },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: 'tool-output-available',
        toolCallId: 'tc-7774',
        output: JSON.stringify({
          status: 'already-executed',
          agentId: 'ai_assistant.qa_7774_agent',
          toolName: 'ai_assistant.qa_update_item',
          pendingActionId: fakeActionId,
          alreadyApplied: true,
          approvalCardShown: false,
          awaitingConfirmation: false,
          executionResult: { updatedCount: 1 },
          message:
            'Mutation "ai_assistant.qa_update_item" was ALREADY applied by a prior confirmed call (idempotency key reused). No approval card was shown and nothing awaits confirmation.',
        }),
      })}\n\n`,
      `data: ${JSON.stringify({ type: 'text-start', id: 'txt-7774' })}\n\n`,
      `data: ${JSON.stringify({
        type: 'text-delta',
        id: 'txt-7774',
        delta: 'This change was already applied earlier — no further approval is required.',
      })}\n\n`,
      `data: ${JSON.stringify({ type: 'text-end', id: 'txt-7774' })}\n\n`,
      `data: ${JSON.stringify({ type: 'finish', finishReason: 'stop' })}\n\n`,
      `data: [DONE]\n\n`,
    ].join('')

    await page.route('**/api/ai_assistant/ai/chat**', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'x-vercel-ai-ui-message-stream': 'v1',
        },
        body: sseBody,
      })
    })

    await page.goto('/backend/config/ai-assistant/playground', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-ai-playground]')).toBeVisible({ timeout: 30_000 })

    const composer = page.locator('#ai-chat-composer')
    await expect(composer).toBeVisible({ timeout: 15_000 })
    await composer.fill('Update item title to QA7774 Alpha v1')
    await composer.press('Enter')

    await expect(
      page.getByText(/already applied earlier/i),
    ).toBeVisible({ timeout: 15_000 })

    // No approval card or confirm button should appear for already-executed.
    await expect(page.locator('[data-ai-mutation-preview-confirm]')).toHaveCount(0)
    await expect(page.locator(`[data-pending-action-id="${fakeActionId}"]`)).toHaveCount(0)
  })
})
