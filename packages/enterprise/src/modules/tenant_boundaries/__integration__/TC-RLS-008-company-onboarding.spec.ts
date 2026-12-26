import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { purgeOnboardingFixture } from '@open-mercato/onboarding/modules/onboarding/__integration__/helpers/workspaceFixture'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { startRlsLiveRuntime } from './helpers/liveRuntime'

export const integrationMeta = {
  dependsOnModules: ['tenant_boundaries', 'onboarding', 'sales'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES'],
}

type Workspace = {
  status: string
  tenant_id: string
  organization_id: string
  preparation_completed_at: Date | null
}

async function readWorkspace(email: string) {
  return withClient(async (client) => {
    const workspace = await client.query<Workspace>(
      'select status, tenant_id, organization_id, preparation_completed_at from onboarding_requests where email_hash = any($1::text[])',
      [lookupHashCandidates(email)],
    )
    return workspace.rows[0]
  })
}

async function readSeries(workspace: Workspace) {
  return withClient(async (client) => {
    const series = await client.query<{ document_kind: string; uses_counter: boolean; backing_sequence: string | null; current_value: number }>(
      `select document_kind, uses_counter, current_value,
              to_regclass('sales_docseq_' || replace(id::text, '-', ''))::text as backing_sequence
         from sales_document_sequences
        where tenant_id = $1 and organization_id = $2
        order by document_kind`,
      [workspace.tenant_id, workspace.organization_id],
    )
    return series.rows
  })
}

async function startOnboardingRuntime(emailCapturePath: string) {
  const overrides = {
    SELF_SERVICE_ONBOARDING_ENABLED: 'true',
    OM_TEST_MODE: 'true',
    OM_DISABLE_EMAIL_DELIVERY: 'true',
    OM_TEST_EMAIL_CAPTURE_PATH: emailCapturePath,
  }
  const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]))
  try {
    Object.assign(process.env, overrides)
    return await startRlsLiveRuntime({ poolMax: 3 })
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function capturedVerificationLink(capturePath: string, recipient: string): Promise<URL> {
  const captured = await readFile(capturePath, 'utf8')
  for (const line of captured.trim().split('\n')) {
    const message: unknown = JSON.parse(line)
    if (!message || typeof message !== 'object' || !('to' in message) || message.to !== recipient
      || !('links' in message) || !Array.isArray(message.links)) continue
    for (const link of message.links) {
      if (typeof link !== 'string') continue
      const url = new URL(link)
      if (url.pathname === '/api/onboarding/onboarding/verify' && url.searchParams.has('token')) return url
    }
  }
  throw new Error('[internal] Onboarding verification email was not captured')
}

test.describe('TC-RLS-008: self-service company onboarding on restricted FORCE RLS', () => {
  test.setTimeout(240_000)

  test('verifies the new workspace, signs in, and claims a scoped sales document number', async ({ browser }, testInfo) => {
    const stamp = randomUUID().slice(0, 8)
    const email = `qa-workspace-${stamp}@example.test`
    const password = `Onboarding!${randomUUID()}9a`
    const mailDirectory = await mkdtemp(path.join(tmpdir(), 'om-rls-onboarding-mail-'))
    const emailCapturePath = path.join(mailDirectory, 'capture.jsonl')
    let runtime: Awaited<ReturnType<typeof startOnboardingRuntime>> | undefined
    let workspace: Workspace | undefined
    try {
      runtime = await startOnboardingRuntime(emailCapturePath)
      const context = await browser.newContext({ baseURL: runtime.baseUrl, locale: 'en-US' })
      const page = await context.newPage()
      try {
        await page.goto('/onboarding')
        await expect(page.getByText('Create your Open Mercato workspace')).toBeVisible()
        await page.getByLabel('Work email').fill(email)
        await page.getByLabel('First name').fill('QA')
        await page.getByLabel('Last name').fill('Operator')
        await page.getByLabel('Organization name').fill(`QA Workspace ${stamp}`)
        await page.locator('#terms').click()
        await page.getByRole('button', { name: 'Send verification email' }).click()
        await expect(page.getByRole('status')).toContainText('Check your inbox')
        const verificationScreenshot = testInfo.outputPath('rls-onboarding-verification-sent.png')
        await page.screenshot({ path: verificationScreenshot, fullPage: true })
        await testInfo.attach('Verification sent', { path: verificationScreenshot, contentType: 'image/png' })

        const verifyUrl = await capturedVerificationLink(emailCapturePath, email)
        await page.goto(verifyUrl.pathname + verifyUrl.search)
        await expect(page).toHaveURL(/\/onboarding\/verify\?token=/)
        await expect(page.locator('form[data-verify-ready="1"]')).toBeVisible()
        await page.getByLabel('Password', { exact: true }).fill(password)
        await page.getByLabel('Confirm password').fill(password)
        await page.getByRole('button', { name: 'Activate workspace' }).click()
        await expect(page).toHaveURL(/\/(?:onboarding\/preparing|login)\?tenant=[a-f0-9-]+/i, { timeout: 60_000 })
        await expect.poll(() => readWorkspace(email), { timeout: 150_000 }).toMatchObject({
          status: 'completed',
          tenant_id: expect.any(String),
          organization_id: expect.any(String),
          preparation_completed_at: expect.any(Date),
        })
        workspace = await readWorkspace(email)
        if (!workspace) throw new Error('[internal] Completed workspace was not recorded')
        await expect(page).toHaveURL(new RegExp(`/login\\?tenant=${workspace.tenant_id}`))
        await expect(page.locator('form[data-auth-ready="1"]')).toBeVisible()
        const acceptCookies = page.getByRole('button', { name: 'Accept cookies', exact: true })
        if (await acceptCookies.isVisible()) await acceptCookies.click()
        await page.getByLabel('Email').fill(email)
        await page.getByLabel('Password', { exact: true }).fill(password)
        await page.getByRole('button', { name: 'Sign in' }).click()
        await expect(page).toHaveURL(/\/backend(?:\/.*)?$/)
        await page.goto('/backend/config/sales')
        await expect(page.getByText('Order number format', { exact: true })).toBeVisible()
        const salesScreenshot = testInfo.outputPath('rls-onboarding-sales-settings.png')
        await page.screenshot({ path: salesScreenshot, fullPage: true })
        await testInfo.attach('Sales settings in the new workspace', { path: salesScreenshot, contentType: 'image/png' })

        const original = await readSeries(workspace)
        expect(original).toEqual(['credit_memo', 'invoice', 'order', 'quote', 'return'].map((kind) => ({
          document_kind: kind, uses_counter: true, backing_sequence: null, current_value: expect.any(Number),
        })))
        const orderSeries = original.find((record) => record.document_kind === 'order')
        if (!orderSeries) throw new Error('[internal] Order series was not provisioned')
        const documentNumber = await page.evaluate(async (scope) => {
          const response = await fetch('/api/sales/document-numbers', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'order', ...scope }),
          })
          const payload: unknown = response.headers.get('content-type')?.includes('application/json')
            ? await response.json()
            : null
          return { status: response.status, payload }
        }, {
          tenantId: workspace.tenant_id,
          organizationId: workspace.organization_id,
        })
        const { payload, status } = documentNumber
        const error = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
          ? payload.error
          : 'No JSON error message'
        expect(status, `Sales document numbering response: ${error}`).toBe(200)
        expect(payload).toMatchObject({ sequence: orderSeries.current_value + 1, number: expect.any(String) })
        expect(await readSeries(workspace)).toEqual(original.map((record) =>
          record.document_kind === 'order' ? { ...record, current_value: record.current_value + 1 } : record,
        ))
      } finally {
        await context.close()
      }
    } finally {
      try {
        await runtime?.stop()
      } finally {
        try {
          await purgeOnboardingFixture(email, workspace?.tenant_id ?? null)
        } finally {
          await rm(mailDirectory, { recursive: true, force: true })
        }
      }
    }
  })
})
