import { expect, type Page } from '@playwright/test'

const playgroundPath = '/backend/config/ai-assistant/playground'

export async function openPlaygroundApproval(
  page: Page,
  { id, agentId, toolName }: { id: string; agentId: string; toolName: string },
  card: 'mutation-preview-card' | 'confirmation-card' = 'mutation-preview-card',
) {
  if (new URL(page.url()).pathname !== playgroundPath) {
    await page.goto(playgroundPath, { waitUntil: 'domcontentloaded' })
  }
  await expect(page.locator('[data-ai-playground]')).toBeVisible()
  const chat = page.locator('[data-ai-playground-chat]')
  await expect(chat).toHaveAttribute('data-ai-playground-chat', agentId)
  const turns = chat.locator('[data-ai-message-ui-parts]')
  const previousTurns = await turns.count()
  const toolCallId = `approval-${id}-${previousTurns}`
  const output = card === 'mutation-preview-card'
    ? { status: 'pending-confirmation', agentId, toolName, pendingActionId: id }
    : { uiPart: { componentId: card, pendingActionId: id } }
  const chunks = [
    { type: 'start', messageId: `message-${toolCallId}` },
    { type: 'tool-input-available', toolCallId, toolName: toolName.replaceAll('.', '__'), input: {} },
    { type: 'tool-output-available', toolCallId, output: JSON.stringify(output) },
    { type: 'finish', finishReason: 'stop' },
  ]
  await page.route((url) => url.pathname === '/api/ai_assistant/ai/chat', (route) => route.fulfill({
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-vercel-ai-ui-message-stream': 'v1',
    },
    body: chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
  }), { times: 1 })

  const composer = chat.locator('#ai-chat-composer')
  await composer.fill('Show me the proposed change.')
  await composer.press('Enter')
  await expect(turns).toHaveCount(previousTurns + 1)

  // On narrow screens the OSS notice can cover the card's action buttons.
  const notice = page.getByTestId('enterprise-gdpr-notice')
  if (await notice.isVisible()) {
    await notice.getByRole('button', { name: /^(Dismiss|Zamknij)$/ }).click()
    await expect(notice).toBeHidden()
  }
}
