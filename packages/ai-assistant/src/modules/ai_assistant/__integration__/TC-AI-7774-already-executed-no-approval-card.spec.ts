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
    await page.goto('/backend/catalog/products', { waitUntil: 'domcontentloaded' })

    const sseBody = [
      `data: ${JSON.stringify({ type: 'start', messageId: 'msg-7774' })}\n\n`,
      `data: ${JSON.stringify({
        type: 'tool-input-available',
        toolCallId: 'tc-7774',
        toolName: 'catalog__bulk_update_products',
        input: { updates: [{ recordId: 'prod-1', title: 'QA7774 Alpha v1' }] },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: 'tool-output-available',
        toolCallId: 'tc-7774',
        output: JSON.stringify({
          status: 'already-executed',
          agentId: 'catalog.merchandising_assistant',
          toolName: 'catalog.bulk_update_products',
          pendingActionId: fakeActionId,
          alreadyApplied: true,
          approvalCardShown: false,
          awaitingConfirmation: false,
          executionResult: { updatedCount: 1 },
          message:
            'Mutation "catalog.bulk_update_products" was ALREADY applied by a prior confirmed call (idempotency key reused). No approval card was shown and nothing awaits confirmation.',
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

    await page.route('**/api/ai_assistant/chat', async (route) => {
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

    const aiTrigger = page.getByRole('button', { name: /\bAI\b|assistant|asystent/i }).first()
    await expect(aiTrigger).toBeVisible({ timeout: 15_000 })
    await aiTrigger.click()

    const chatInput = page.locator('textarea, input[type="text"]').filter({ hasNotText: '' }).last()
    await expect(chatInput).toBeVisible({ timeout: 10_000 })
    await chatInput.fill('Update product title to QA7774 Alpha v1')
    await chatInput.press('Enter')

    await expect(
      page.getByText(/already applied earlier/i),
    ).toBeVisible({ timeout: 15_000 })

    // No approval card (Confirm / Potwierdź button) should appear for already-executed.
    await expect(
      page.locator('[data-pending-action-id="00000000-0000-4000-8000-000000007774"]'),
    ).toHaveCount(0)
  })
})
