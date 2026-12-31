import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createBusinessRuleFixture,
  createRuleSetFixture,
  deleteBusinessRuleIfExists,
  deleteRuleSetIfExists,
} from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'business_rules', 'workflows', 'sales', 'api_keys', 'directory', 'auth'],
}

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

function scopeCookie(tenantId: string | null, organizationId: string | null): string {
  return [
    `om_selected_tenant=${encodeURIComponent(tenantId ?? '')}`,
    `om_selected_org=${encodeURIComponent(organizationId ?? '__all__')}`,
  ].join('; ')
}

async function scopedGet(
  request: APIRequestContext,
  path: string,
  options: { token: string; cookie: string },
) {
  return request.fetch(`${appBaseUrl()}${path}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${options.token}`,
      Cookie: options.cookie,
      'Content-Type': 'application/json',
      Origin: appBaseUrl(),
    },
  })
}

async function createWorkflowDefinitionFixture(
  request: APIRequestContext,
  token: string,
  stamp: string,
  label: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/workflows/definitions', {
    token,
    data: {
      workflowId: `qa-wf-2825-${label}-${stamp}`,
      workflowName: `QA WF 2825 ${label} ${stamp}`,
      version: 1,
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [
          {
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'auto',
          },
        ],
      },
    },
  })
  const body = await readJsonSafe<{ data?: { id?: string } }>(response)
  expect(response.status(), `POST /api/workflows/definitions (${label}) should return 201`).toBe(201)
  return expectId(body?.data?.id, `Workflow definition id (${label})`)
}

async function insertRuleExecutionLog(input: {
  ruleId: string
  tenantId: string
  organizationId: string
  entityType: string
}): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into rule_execution_logs
         (rule_id, entity_id, entity_type, execution_result, input_context, output_context, error_message, execution_time_ms, tenant_id, organization_id, executed_by, executed_at)
       values ($1, $2, $3, 'SUCCESS', $4::jsonb, $5::jsonb, null, 12, $6, $7, null, now())
       returning id::text as id`,
      [
        input.ruleId,
        randomUUID(),
        input.entityType,
        JSON.stringify({ eventType: 'updated' }),
        JSON.stringify({ allowed: true }),
        input.tenantId,
        input.organizationId,
      ],
    )
    return expectId(result.rows[0]?.id, 'Inserted rule execution log id')
  })
}

async function createChannelFixture(
  request: APIRequestContext,
  token: string,
  name: string,
  code: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/channels', {
    token,
    data: { name, code },
  })
  const body = await readJsonSafe<{ id?: string; channelId?: string }>(response)
  expect(response.ok(), `POST /api/sales/channels should succeed: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return expectId(body?.channelId ?? body?.id, 'Sales channel id')
}

async function createQuoteWithChannelFixture(
  request: APIRequestContext,
  token: string,
  channelId: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/quotes', {
    token,
    data: { currencyCode: 'USD', channelId },
  })
  const body = await readJsonSafe<{ id?: string; quoteId?: string }>(response)
  expect(response.ok(), `POST /api/sales/quotes should succeed: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return expectId(body?.quoteId ?? body?.id, 'Sales quote id')
}

const TENANT_B_FEATURES = [
  'customers.deals.view',
  'customers.deals.manage',
  'business_rules.view',
  'business_rules.manage',
  'business_rules.manage_sets',
  'business_rules.view_logs',
  'workflows.view',
  'workflows.definitions.view',
  'workflows.definitions.create',
  'workflows.definitions.edit',
  'workflows.definitions.delete',
  'sales.quotes.view',
  'sales.quotes.manage',
  'sales.channels.view',
  'sales.channels.manage',
]

const READ_ONLY_DETAIL_FEATURES = [
  'customers.deals.view',
  'business_rules.view',
  'business_rules.view_logs',
  'workflows.view',
  'workflows.definitions.view',
  'sales.quotes.view',
]

/**
 * TC-CRM-2825 [P0]: Structural tenant scope on detail GET routes & switched-tenant enrichment (#2825)
 *
 * Verifies live HTTP + PostgreSQL enforcement through the real auth parser,
 * organization scope resolver, API dispatcher, and MikroORM queries for:
 * 1. Tenant-bound principals reading their own records vs another tenant's records
 *    across deals detail/stats, business rules/sets/logs detail, and workflow definition detail.
 * 2. A non-super-admin API key with absent/null tenant scope (`tenant_id = NULL`,
 *    `organization_id = NULL`, `created_by = NULL`) failing closed on every detail route.
 * 3. Explicit super-admin cross-tenant read allowance and switched-tenant enrichment
 *    (`GET /api/sales/quotes` attaching the active switched tenant's `channelName`).
 */
test.describe('TC-CRM-2825: Structural tenant scope on detail GET routes (#2825)', () => {
  test('enforces own-tenant reads, cross-tenant denials, null-tenant API key denial, super-admin allowance, and switched-tenant enrichment', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const tenantAScope = getTokenContext(adminToken)
    const tenantAId = expectId(tenantAScope.tenantId, 'Tenant A id')
    const orgAId = expectId(tenantAScope.organizationId, 'Tenant A org id')

    const stamp = randomUUID().slice(0, 8)
    const password = `Scope2825!${stamp}`

    // Tenant A fixtures
    let dealAId: string | null = null
    let ruleAId: string | null = null
    let ruleSetAId: string | null = null
    let logAId: string | null = null
    let workflowAId: string | null = null

    // Tenant B fixtures
    let tenantBId: string | null = null
    let orgBId: string | null = null
    let roleBId: string | null = null
    let userBId: string | null = null
    let userBToken: string | null = null
    let dealBId: string | null = null
    let ruleBId: string | null = null
    let ruleSetBId: string | null = null
    let logBId: string | null = null
    let workflowBId: string | null = null
    let channelBId: string | null = null
    let quoteBId: string | null = null

    // Null-tenant non-super-admin API key fixtures
    let nullTenantRoleId: string | null = null
    let nullTenantApiKeyId: string | null = null
    let nullTenantKeyContext: APIRequestContext | null = null

    const dealATitle = `QA 2825 Deal A ${stamp}`
    const dealBTitle = `QA 2825 Deal B ${stamp}`
    const channelBName = `QA 2825 Channel B ${stamp}`

    try {
      // 1. Create Tenant A fixtures
      dealAId = await createDealFixture(request, adminToken, { title: dealATitle, closureOutcome: 'won' })
      ruleAId = await createBusinessRuleFixture(request, adminToken, {
        ruleId: `QA_2825_A_${stamp}`,
        ruleName: `QA 2825 Rule A ${stamp}`,
        ruleType: 'GUARD',
        entityType: 'QaScope2825Entity',
        eventType: 'beforeSave',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
        enabled: true,
        priority: 100,
      })
      ruleSetAId = await createRuleSetFixture(request, adminToken, {
        setId: `qa-2825-set-a-${stamp}`,
        setName: `QA 2825 Set A ${stamp}`,
        enabled: true,
        tenantId: tenantAId,
        organizationId: orgAId,
      })
      logAId = await insertRuleExecutionLog({
        ruleId: ruleAId,
        tenantId: tenantAId,
        organizationId: orgAId,
        entityType: `QaScope2825A_${stamp}`,
      })
      workflowAId = await createWorkflowDefinitionFixture(request, adminToken, stamp, 'a')

      // 2. Create Tenant B + Organization B + Tenant B principal
      const tenantBRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 2825 Tenant B ${stamp}` },
      })
      expect(tenantBRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      tenantBId = expectId((await readJsonSafe<{ id?: string }>(tenantBRes))?.id, 'Tenant B id')
      expect(tenantBId).not.toBe(tenantAId)

      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 2825 Org B ${stamp}`,
        tenantId: tenantBId,
      })

      roleBId = await createRoleFixture(request, superadminToken, {
        name: `qa-2825-tenant-b-${stamp}`,
        tenantId: tenantBId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleBId,
        features: TENANT_B_FEATURES,
        organizations: [orgBId],
      })

      const userBEmail = `qa-2825-b-${stamp}@example.test`
      userBId = await createUserFixture(request, superadminToken, {
        email: userBEmail,
        password,
        organizationId: orgBId,
        roles: [roleBId],
      })
      userBToken = await getAuthToken(request, userBEmail, password)

      // 3. Create Tenant B fixtures using Tenant B's own principal
      dealBId = await createDealFixture(request, userBToken, { title: dealBTitle, closureOutcome: 'won' })
      ruleBId = await createBusinessRuleFixture(request, userBToken, {
        ruleId: `QA_2825_B_${stamp}`,
        ruleName: `QA 2825 Rule B ${stamp}`,
        ruleType: 'GUARD',
        entityType: 'QaScope2825Entity',
        eventType: 'beforeSave',
        conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
        enabled: true,
        priority: 100,
      })
      ruleSetBId = await createRuleSetFixture(request, userBToken, {
        setId: `qa-2825-set-b-${stamp}`,
        setName: `QA 2825 Set B ${stamp}`,
        enabled: true,
        tenantId: tenantBId,
        organizationId: orgBId,
      })
      logBId = await insertRuleExecutionLog({
        ruleId: ruleBId,
        tenantId: tenantBId,
        organizationId: orgBId,
        entityType: `QaScope2825B_${stamp}`,
      })
      workflowBId = await createWorkflowDefinitionFixture(request, userBToken, stamp, 'b')
      channelBId = await createChannelFixture(request, userBToken, channelBName, `qa2825b${stamp}`)
      quoteBId = await createQuoteWithChannelFixture(request, userBToken, channelBId)

      // 4. Create a non-super-admin API key and strip its tenant/org/creator in DB before first use
      //    so the live auth parser resolves `{ isApiKey: true, tenantId: null, orgId: null, isSuperAdmin: false }`.
      nullTenantRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-2825-null-key-role-${stamp}`,
        tenantId: tenantAId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: nullTenantRoleId,
        features: READ_ONLY_DETAIL_FEATURES,
        organizations: null,
      })
      const apiKeyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: superadminToken,
        data: {
          name: `QA 2825 Null Tenant Key ${stamp}`,
          roles: [nullTenantRoleId],
          organizationId: null,
        },
      })
      expect(apiKeyRes.status(), 'POST /api/api_keys/keys should return 201').toBe(201)
      const apiKeyBody = await readJsonSafe<{ id?: string; secret?: string }>(apiKeyRes)
      nullTenantApiKeyId = expectId(apiKeyBody?.id, 'Null-tenant API key id')
      const nullTenantApiKeySecret = expectId(apiKeyBody?.secret, 'Null-tenant API key secret')

      await withClient(async (client) => {
        const updated = await client.query(
          'update api_keys set tenant_id = null, organization_id = null, created_by = null where id = $1',
          [nullTenantApiKeyId],
        )
        expect(updated.rowCount).toBe(1)
      })

      nullTenantKeyContext = await playwrightRequest.newContext({
        baseURL: appBaseUrl(),
        extraHTTPHeaders: { 'x-api-key': nullTenantApiKeySecret },
      })

      const tenantADetailPaths = [
        `/api/customers/deals/${encodeURIComponent(dealAId)}`,
        `/api/customers/deals/${encodeURIComponent(dealAId)}/stats`,
        `/api/business_rules/rules/${encodeURIComponent(ruleAId)}`,
        `/api/business_rules/sets/${encodeURIComponent(ruleSetAId)}`,
        `/api/business_rules/logs/${encodeURIComponent(logAId)}`,
        `/api/workflows/definitions/${encodeURIComponent(workflowAId)}`,
      ]

      const tenantBDetailPaths = [
        `/api/customers/deals/${encodeURIComponent(dealBId)}`,
        `/api/customers/deals/${encodeURIComponent(dealBId)}/stats`,
        `/api/business_rules/rules/${encodeURIComponent(ruleBId)}`,
        `/api/business_rules/sets/${encodeURIComponent(ruleSetBId)}`,
        `/api/business_rules/logs/${encodeURIComponent(logBId)}`,
        `/api/workflows/definitions/${encodeURIComponent(workflowBId)}`,
      ]

      // --- Assertion 1: Tenant-bound principals read their own records (200) ---
      for (const path of tenantADetailPaths) {
        const res = await apiRequest(request, 'GET', path, { token: adminToken })
        expect(res.status(), `Tenant A reading own ${path} should return 200`).toBe(200)
      }
      for (const path of tenantBDetailPaths) {
        const res = await apiRequest(request, 'GET', path, { token: userBToken })
        expect(res.status(), `Tenant B reading own ${path} should return 200`).toBe(200)
      }

      // --- Assertion 2: Tenant-bound principals reading another tenant's records are denied (404) ---
      for (const path of tenantBDetailPaths) {
        const res = await apiRequest(request, 'GET', path, { token: adminToken })
        expect(res.status(), `Tenant A reading Tenant B ${path} must return 404`).toBe(404)
        const text = await res.text()
        expect(text).not.toContain(dealBTitle)
        expect(text).not.toContain(`QA_2825_B_${stamp}`)
        expect(text).not.toContain(`qa-2825-set-b-${stamp}`)
      }
      for (const path of tenantADetailPaths) {
        const res = await apiRequest(request, 'GET', path, { token: userBToken })
        expect(res.status(), `Tenant B reading Tenant A ${path} must return 404`).toBe(404)
        const text = await res.text()
        expect(text).not.toContain(dealATitle)
        expect(text).not.toContain(`QA_2825_A_${stamp}`)
        expect(text).not.toContain(`qa-2825-set-a-${stamp}`)
      }

      // Spoofed scope cookie from a non-super-admin must still never expose Tenant B records
      const tenantBScopeCookie = scopeCookie(tenantBId, orgBId)
      for (const path of tenantBDetailPaths) {
        const res = await scopedGet(request, path, { token: adminToken, cookie: tenantBScopeCookie })
        expect([403, 404], `Tenant A with spoofed Tenant B cookie on ${path} must be denied`).toContain(res.status())
        const text = await res.text()
        expect(text).not.toContain(dealBTitle)
      }

      // --- Assertion 3: Non-super-admin API key with absent/null tenant scope is denied ---
      const tenantAScopeCookie = scopeCookie(tenantAId, orgAId)
      for (const path of tenantADetailPaths) {
        const directRes = await retryApiKeyVerification(() => nullTenantKeyContext!.get(path))
        expect(
          [403, 404],
          `Null-tenant non-super-admin API key must be denied on ${path}`,
        ).toContain(directRes.status())
        const directText = await directRes.text()
        expect(directText).not.toContain(dealATitle)
        expect(directText).not.toContain(`QA_2825_A_${stamp}`)

        const spoofedRes = await retryApiKeyVerification(() =>
          nullTenantKeyContext!.get(path, { headers: { Cookie: tenantAScopeCookie } }),
        )
        expect(
          [403, 404],
          `Null-tenant non-super-admin API key with spoofed tenant cookie must be denied on ${path}`,
        ).toContain(spoofedRes.status())
        const spoofedText = await spoofedRes.text()
        expect(spoofedText).not.toContain(dealATitle)
      }

      // --- Assertion 4: Explicit super-admin allowance across switched tenant ---
      // Without switching tenant, a tenant-bound superadmin remains scoped to Tenant A.
      for (const path of tenantBDetailPaths) {
        const res = await apiRequest(request, 'GET', path, { token: superadminToken })
        expect(res.status(), `Tenant-bound superadmin reading Tenant B ${path} without tenant switch must return 404`).toBe(404)
      }

      // When switched to Tenant B via scope cookies, superadmin can read Tenant B's records.
      for (const path of tenantBDetailPaths) {
        const res = await scopedGet(request, path, {
          token: superadminToken,
          cookie: tenantBScopeCookie,
        })
        expect(res.status(), `Switched-tenant superadmin reading Tenant B ${path} should return 200`).toBe(200)
      }

      // --- Assertion 5: Switched-tenant enrichment behavior (sales/documents/factory.ts) ---
      const superadminQuotesRes = await scopedGet(
        request,
        `/api/sales/quotes?id=${encodeURIComponent(quoteBId)}`,
        {
          token: superadminToken,
          cookie: tenantBScopeCookie,
        },
      )
      expect(superadminQuotesRes.status(), 'Switched-tenant superadmin listing Tenant B quote should return 200').toBe(200)
      const superadminQuotesBody = await readJsonSafe<{
        items?: Array<{ id?: string; channelId?: string | null; channelName?: string | null }>
      }>(superadminQuotesRes)
      const enrichedQuote = superadminQuotesBody?.items?.find((item) => item.id === quoteBId)
      expect(enrichedQuote, 'Switched-tenant superadmin should see Tenant B quote').toBeTruthy()
      expect(enrichedQuote?.channelId).toBe(channelBId)
      expect(enrichedQuote?.channelName, 'Enrichment hook should resolve Tenant B channelName under switched tenant').toBe(
        channelBName,
      )

      // Tenant A must not see Tenant B's quote or channel enrichment
      const crossTenantQuotesRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quotes?id=${encodeURIComponent(quoteBId)}`,
        { token: adminToken },
      )
      expect(crossTenantQuotesRes.status()).toBe(200)
      const crossTenantQuotesBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(crossTenantQuotesRes)
      expect(crossTenantQuotesBody?.items?.some((item) => item.id === quoteBId)).toBe(false)
    } finally {
      if (nullTenantKeyContext) await nullTenantKeyContext.dispose()
      if (nullTenantApiKeyId) {
        await withClient(async (client) => {
          await client.query('delete from api_keys where id = $1', [nullTenantApiKeyId])
        }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, superadminToken, nullTenantRoleId)

      // Clean up execution logs first (FK to business_rules)
      if (logAId || logBId) {
        await withClient(async (client) => {
          const ids = [logAId, logBId].filter((value): value is string => Boolean(value))
          if (ids.length) {
            await client.query('delete from rule_execution_logs where id = any($1::bigint[])', [ids])
          }
        }).catch(() => undefined)
      }

      // Clean up Tenant A fixtures
      if (workflowAId) {
        await apiRequest(request, 'DELETE', `/api/workflows/definitions/${encodeURIComponent(workflowAId)}`, {
          token: adminToken,
        }).catch(() => undefined)
      }
      await deleteRuleSetIfExists(request, adminToken, ruleSetAId)
      await deleteBusinessRuleIfExists(request, adminToken, ruleAId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealAId)

      // Clean up Tenant B fixtures
      if (userBToken) {
        await deleteSalesEntityIfExists(request, userBToken, '/api/sales/quotes', quoteBId)
        await deleteGeneralEntityIfExists(request, userBToken, '/api/sales/channels', channelBId)
        if (workflowBId) {
          await apiRequest(request, 'DELETE', `/api/workflows/definitions/${encodeURIComponent(workflowBId)}`, {
            token: userBToken,
          }).catch(() => undefined)
        }
        await deleteRuleSetIfExists(request, userBToken, ruleSetBId)
        await deleteBusinessRuleIfExists(request, userBToken, ruleBId)
        await deleteEntityIfExists(request, userBToken, '/api/customers/deals', dealBId)
      }
      await deleteUserIfExists(request, superadminToken, userBId)
      await deleteRoleIfExists(request, superadminToken, roleBId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId)
    }
  })
})
