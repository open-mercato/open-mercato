import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteAttachmentPartitionIfExists } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const settingsPage = '/backend/config/attachments'
const partitionsApi = '/api/attachments/partitions'
const selectedModel = 'GPT-4o Mini (Faster, Lower Cost)'
const enterpriseEnabled = /^(1|true|yes|y|on|enable|enabled)$/i.test(
  process.env.OM_ENABLE_ENTERPRISE_MODULES?.trim() ?? '',
)
const expectedBySelection = {
  '': { status: /^(external|unavailable)$/, text: /OpenAI/i, modelPicker: true },
  'open-mercato/tesseract': enterpriseEnabled
    ? { status: 'on-host', text: /Tesseract/, modelPicker: false }
    : { status: 'unavailable', text: /OM_ENABLE_ENTERPRISE_MODULES=true/, modelPicker: false },
  off: { status: 'disabled', text: /disabled by deployment/, modelPicker: false },
  'qa/missing-ocr-provider': { status: 'unavailable', text: /not registered/, modelPicker: false },
} as const

test('TC-ATT-033: partition edit persists OCR and discloses the deployment provider', async ({ page, request }) => {
  const selection = process.env.OM_DOCUMENT_OCR_PROVIDER?.trim() ?? ''
  const expected = expectedBySelection[selection as keyof typeof expectedBySelection]
  test.skip(!expected, 'This deployment provider is outside the OCR settings test matrix')

  const token = await getAuthToken(request, 'admin')
  const code = `qa_ocr_${randomUUID().replaceAll('-', '')}`
  const create = await apiRequest(request, 'POST', partitionsApi, {
    token,
    data: { code, title: code, requiresOcr: false, storageDriver: 'local' },
  })
  test.skip(create.status() === 403, 'Partition settings are locked in this deployment')
  expect(create.status()).toBe(201)
  const id = expectId((await readJsonSafe<{ item: { id: string } }>(create))?.item.id, 'OCR partition fixture')
  try {
    await login(page, 'admin')
    await page.goto(settingsPage)
    await page.getByPlaceholder('Search partitions…').fill(code)
    const row = page.getByRole('row').filter({ has: page.getByText(code, { exact: true }) })
    const dialog = page.getByRole('dialog', { name: 'Edit partition' })
    const checkbox = dialog.getByRole('checkbox', { name: 'Require OCR/text extraction' })
    const disclosure = dialog.getByTestId('ocr-deployment-disclosure')
    const model = dialog.getByRole('combobox', { name: 'OCR Model' })

    const edit = async () => {
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
      await expect(dialog).toBeVisible()
    }
    await edit()
    await expect(checkbox).not.toBeChecked()
    await expect(disclosure).toHaveCount(0)
    await checkbox.check()
    await expect(disclosure).toHaveAttribute('data-ocr-status', expected.status)
    await expect(disclosure).toContainText(expected.text)
    await expect(model).toHaveCount(expected.modelPicker ? 1 : 0)
    if (expected.modelPicker) {
      await model.click()
      await page.getByRole('option', { name: selectedModel }).click()
    }
    await dialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog).toBeHidden()

    await page.reload()
    await page.getByPlaceholder('Search partitions…').fill(code)
    await edit()
    await expect(checkbox).toBeChecked()
    await expect(disclosure).toHaveAttribute('data-ocr-status', expected.status)
    await expect(disclosure).toContainText(expected.text)
    await expect(model).toHaveCount(expected.modelPicker ? 1 : 0)
    if (expected.modelPicker) await expect(model).toHaveText(selectedModel)
    await checkbox.uncheck()
    await expect(disclosure).toHaveCount(0)
    await expect(model).toHaveCount(0)
  } finally {
    await deleteAttachmentPartitionIfExists(request, token, id)
  }
})

test('TC-ATT-033: a user without attachments.manage cannot read or change partitions', async ({ page, request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const code = `qa_ocr_${randomUUID().replaceAll('-', '')}`
  const roleId = await createRoleFixture(request, superadminToken, { tenantId, name: code })
  let userId: string | null = null
  let unexpectedPartitionId: string | null = null
  try {
    await setRoleAclFeatures(request, superadminToken, { roleId, features: ['attachments.view'], organizations: [organizationId] })
    const email = `${code}@example.test`
    const password = `Qa1!${randomUUID()}`
    userId = await createUserFixture(request, superadminToken, { email, password, organizationId, roles: [roleId] })
    const token = await getAuthToken(request, email, password)
    const deniedList = await apiRequest(request, 'GET', partitionsApi, { token })
    expect(deniedList.status()).toBe(403)
    const deniedWrite = await apiRequest(request, 'POST', partitionsApi, {
      token,
      data: { code, title: code, requiresOcr: true, storageDriver: 'local' },
    })
    if (deniedWrite.status() === 201) {
      unexpectedPartitionId = (await readJsonSafe<{ item: { id: string } }>(deniedWrite))?.item.id ?? null
    }
    expect(deniedWrite.status()).toBe(403)

    const signIn = await page.request.post('/api/auth/login', { form: { email, password } })
    expect(signIn.ok()).toBe(true)
    const response = await page.goto(settingsPage)
    expect(response?.status()).toBeLessThan(500)
    await expect(page.getByText('Access Denied', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add partition' })).toHaveCount(0)
  } finally {
    await deleteAttachmentPartitionIfExists(request, adminToken, unexpectedPartitionId)
    await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
  }
})
