import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun,
  createExportOrganization,
  readArchiveRows,
  readRunArchive,
  removeFixtures,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'customer_accounts', 'attachments'],
}

test('TC-DXGDPR-001: email resolves CRM person and portal user, dry run equals exported counts, archive contains subject.json and files', async ({
  page,
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const organization = await createExportOrganization(request, token)
    cleanup.unshift(organization.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `anna.gdpr.${suffix}@example.com`

    // 1. Create CRM person with email
    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: organization.id,
      data: {
        firstName: 'Anna',
        lastName: 'Kowalska',
        displayName: `Anna Kowalska ${suffix}`,
        primaryEmail: email,
      },
    })
    expect(personRes.status(), 'POST /api/customers/people should succeed').toBe(201)
    const personBody = await readJsonSafe<{ id?: string; entityId?: string }>(personRes)
    const personId = personBody?.id ?? personBody?.entityId
    expect(personId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${personId}`, {
        token,
        selectedOrgId: organization.id,
      }).catch(() => undefined)
    })

    // 2. Create portal customer account with same email
    const portalRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
      token,
      selectedOrgId: organization.id,
      data: {
        email,
        password: `Aa1!${suffix}`,
        displayName: `Anna Portal ${suffix}`,
      },
    })
    expect(portalRes.status(), 'POST /api/customer_accounts/admin/users should succeed').toBe(201)
    const portalBody = await readJsonSafe<{ user?: { id?: string } }>(portalRes)
    const portalUserId = portalBody?.user?.id
    expect(portalUserId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customer_accounts/admin/users/${portalUserId}`, {
        token,
        selectedOrgId: organization.id,
      }).catch(() => undefined)
    })

    // 3. Attach a file to the CRM person
    const partitionId = randomUUID()
    const partitionCode = `qa_dxgdpr_${suffix}`
    await withClient((client) =>
      client.query(
        `insert into attachment_partitions
           (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
         values ($1, $2, 'QA GDPR Subject', 'local', '{}'::jsonb, false, false, $3, $4, now(), now())`,
        [partitionId, partitionCode, organization.tenantId, organization.id],
      ),
    )
    cleanup.unshift(() =>
      withClient((client) => client.query('delete from attachment_partitions where id = $1', [partitionId])),
    )

    const fileBytes = Buffer.from(`gdpr-subject-attachment-${suffix}`, 'utf8')
    const attachment = await uploadAttachmentFixture(request, token, {
      selectedOrgId: organization.id,
      entityId: 'customers:customer_entity',
      partitionCode,
      recordId: personId!,
      fileName: 'signed-consent.txt',
      mimeType: 'text/plain',
      buffer: fileBytes,
    })
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${attachment.id}`, {
        token,
        selectedOrgId: organization.id,
      }).catch(() => undefined)
    })

    // 4. API resolve + estimate parity check
    const resolveRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token,
      data: {
        organizationId: organization.id,
        identifiers: [{ kind: 'email', value: email }],
      },
    })
    expect(resolveRes.status()).toBe(200)
    const resolved = await readJsonSafe<{
      subjects: Array<{ kind: string; id: string; maskedLabel: string; defaultSelected: boolean }>
      scanIncomplete: boolean
    }>(resolveRes)
    expect(resolved?.scanIncomplete).toBe(false)
    expect(resolved?.subjects.some((s) => s.kind === 'customers:person' && s.id === personId)).toBe(true)
    expect(resolved?.subjects.some((s) => s.kind === 'customer_accounts:user' && s.id === portalUserId)).toBe(true)

    const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/estimate', {
      token,
      data: {
        organizationId: organization.id,
        subjects: [
          { kind: 'customers:person', id: personId! },
          { kind: 'customer_accounts:user', id: portalUserId! },
        ],
        identifiers: [{ kind: 'email', value: email }],
      },
    })
    expect(estimateRes.status()).toBe(200)
    const estimate = await readJsonSafe<{
      classes: Array<{ classId: string; moduleId: string; records: number; files: number; status: string }>
      totals: { records: number; files: number }
    }>(estimateRes)
    expect(estimate?.totals.records).toBeGreaterThanOrEqual(2)
    expect(estimate?.totals.files).toBe(1)

    // 5. Drive /backend/config/data-exit/subject UI end-to-end and queue the run
    await login(page, 'superadmin')
    await page.goto('/backend/config/data-exit/subject', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('subject-identifier-value')).toBeVisible()

    // Select the isolated organization so lookup is strictly scoped
    await page.getByTestId('subject-organization-select').click()
    await page.getByRole('option', { name: organization.name }).click()

    await page.getByTestId('subject-identifier-value').fill(email)
    await page.getByTestId('subject-dry-run-button').click()

    await expect(page.getByTestId('subject-matched-people')).toBeVisible()
    await expect(page.getByTestId('subject-row-customers:person')).toBeVisible()
    await expect(page.getByTestId('subject-row-customer_accounts:user')).toBeVisible()
    await expect(page.getByTestId('subject-estimate-total-records')).toHaveText(String(estimate!.totals.records))
    await expect(page.getByTestId('subject-estimate-total-files')).toHaveText('1')

    await page.getByTestId('subject-export-button').click()
    await page.waitForURL(/\/backend\/config\/data-exit\/[0-9a-f-]{36}$/i)
    const runId = page.url().split('/').pop()!
    cleanup.unshift(() => cleanupRun(request, token, runId))

    // 6. Drain worker, download ZIP archive, verify subject.json, jsonl parity & files
    const entries = await readRunArchive(request, token, runId)
    expect(entries.has('subject.json')).toBe(true)
    expect(entries.has('index.json')).toBe(true)
    expect(entries.get(`files/${attachment.id}`)).toEqual(fileBytes)

    const subjectManifest = JSON.parse(entries.get('subject.json')!.toString('utf8')) as {
      format: string
      status: string
      request: { identifierKinds: string[]; maskedIdentifiers: Array<{ kind: string; maskedValue: string }> }
      subjects: Array<{ kind: string; id: string; maskedLabel?: string }>
      classes: Array<{
        classId: string
        moduleId: string
        status: string
        sections: Array<{ key: string; file: string; records: number }>
      }>
      files: { ok: Array<{ attachmentId: string }>; failed: unknown[] }
    }
    expect(subjectManifest.format).toBe('open-mercato.data-exit.subject')
    expect(subjectManifest.status).toBe('complete')
    expect(subjectManifest.request.identifierKinds).toContain('email')
    expect(subjectManifest.files.ok.some((f) => f.attachmentId === attachment.id)).toBe(true)
    expect(subjectManifest.files.ok.length).toBe(estimate!.totals.files)
    // Raw email must never appear in subject.json manifest
    expect(entries.get('subject.json')!.toString('utf8')).not.toContain(email)

    const customerRows = readArchiveRows(entries, 'customers')
    const portalRows = readArchiveRows(entries, 'customer_accounts')
    expect(customerRows.some((row) => row.id === personId)).toBe(true)
    expect(portalRows.some((row) => row.id === portalUserId)).toBe(true)
    // Secrets must never be exported
    expect(JSON.stringify(portalRows)).not.toContain('passwordHash')
    expect(JSON.stringify(portalRows)).not.toContain('emailHash')

    // Dry-run per-module record counts match exported archive counts
    for (const estClass of estimate!.classes) {
      const exportedClass = subjectManifest.classes.find((c) => c.classId === estClass.classId)
      expect(exportedClass, `Manifest missing class ${estClass.classId}`).toBeTruthy()
      const exportedRecords = exportedClass!.sections.reduce((sum, s) => sum + s.records, 0)
      expect(exportedRecords).toBe(estClass.records)
    }
  } finally {
    await removeFixtures(cleanup)
  }
})
