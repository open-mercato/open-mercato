import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { buildMinimalFormSchema } from '@open-mercato/core/helpers/integration/formsFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createDictionary, deleteDictionary } from './helpers/dataExit'

export const OWNER_WAVE_MODULE_IDS = [
  // Existing CRM + attachments
  'customers',
  'sales',
  'attachments',
  // Wave 1: staff + portal
  'auth',
  'customer_accounts',
  'staff',
  // Wave 2: checkout + cart + promotions
  'checkout',
  'cart',
  'promotions',
  // Wave 3: forms + dictionaries + workflows
  'forms',
  'dictionaries',
  'workflows',
  // Wave 4: communication
  'messages',
  'communication_channels',
  'phone_calls',
  'inbox_ops',
  // Wave 5: devices + integrations + api_keys
  'devices',
  'integrations',
  'api_keys',
  // Wave 6: notifications
  'notifications',
  'push_notifications',
] as const

export const TENANT_SCOPE_WAVE_MODULE_IDS = [
  'auth',
  'customer_accounts',
  'notifications',
  'devices',
  'push_notifications',
] as const

export const WAVE_STAFF_FEATURES = [
  'auth.profile.view',
  'auth.profile.manage',
  'auth.sidebar.manage',
  'notifications.view',
  'notifications.manage_preferences',
  'messages.view',
  'messages.compose',
  'communication_channels.view',
  'communication_channels.connect_user_channel',
  'devices.view',
  'devices.manage',
  'api_keys.view',
  'api_keys.create',
] as const

export type ModuleWritePathRecord = {
  moduleId: string
  writePath: 'http' | 'http+sql' | 'sql_fallback'
  note?: string
}

export type OrgRef = {
  id: string
  name: string
  tenantId: string
}

export type WaveOrgFixtureBundle = {
  label: string
  suffix: string
  org: OrgRef
  writePaths: ModuleWritePathRecord[]
  // Every omitted secret / credential / opaque structured-content sentinel for this org
  secretSentinels: string[]
  // Recognizable own values that must NEVER leak into a foreign org's export
  isolationNeedles: string[]
  crm: {
    personId: string
    firstName: string
    lastName: string
    displayName: string
    primaryEmail: string
    orderId: string
    orderComment: string
    orderMetaSecret: string
    attachmentId: string
    attachmentFileName: string
    attachmentBytes: Buffer
  }
  staffPortal: {
    staffRoleId: string
    staffRoleName: string
    staffUserId: string
    staffEmail: string
    staffPassword: string
    sidebarGroupLabelSecret: string
    portalUserId: string
    portalEmail: string
    portalDisplayName: string
    portalPassword: string
    teamMemberId: string
    teamMemberDisplayName: string
    leaveRequestId: string
    leaveNote: string
    leaveDecisionComment: string
  }
  checkoutCart: {
    checkoutLinkId: string
    checkoutLinkName: string
    checkoutTermsTitle: string
    checkoutGatewaySecret: string
    checkoutDraftLinkId: string
    checkoutDraftPassword: string
    checkoutTransactionId: string
    checkoutTxEmail: string
    checkoutTxCustomSecret: string
    checkoutTxMarkdownHashSecret: string
    checkoutTxIdempotencySecret: string
    cartId: string
    cartEmail: string
    cartNote: string
    cartTokenHashSecret: string
    cartBuyerDigestSecret: string
    cartMetaSecret: string
    cartUnreviewedTotalSecret: string
    promotionId: string
    promotionName: string
    promotionCodeId: string
    promotionCodeValue: string
  }
  formsDictWorkflow: {
    dictionaryId: string
    dictionaryEntryId: string
    dictionaryEntryValue: string
    dictionaryEntryLabel: string
    formId: string
    formKey: string
    formName: string
    formVersionId: string
    formDistributionId: string
    formCompletionTitle: string
    formDistPassthroughSecret: string
    formInvitationId: string
    formInvitationEmail: string
    formInvitationName: string
    formInvitationRawToken: string
    formSubmissionId: string | null
    workflowDefinitionId: string
    workflowId: string
    workflowName: string
    workflowCategory: string
    workflowInstanceId: string
    workflowContextSecret: string
    workflowLabelSecret: string
  }
  communication: {
    messageId: string
    messageSubject: string
    messageBody: string
    messagePrimaryActionId: string
    messageActionLabelSecret: string
    channelId: string
    channelDisplayName: string
    systemEmailDeliveryId: string
    systemEmailRecipient: string
    systemEmailSubject: string
    systemEmailHtmlSecret: string
    systemEmailTextSecret: string
    systemEmailAttachmentSecret: string
    phoneCallId: string
    phoneExternalCallId: string
    phoneParticipantId: string
    phoneParticipantName: string
    phoneParticipantEmail: string
    phoneRawSnapshotSecret: string
    phoneParticipantMetaSecret: string
    inboxEmailId: string
    inboxSubject: string
    inboxSenderEmail: string
    inboxThreadSecret: string
    inboxMetaSecret: string
  }
  devicesIntegrations: {
    deviceId: string
    deviceClientId: string
    devicePushTokenSecret: string
    integrationId: string
    integrationSecretKey: string
    integrationWebhookSecret: string
    integrationLogId: string
    integrationLogCode: string
    integrationLogMessageSecret: string
    integrationLogPayloadSecret: string
    apiKeyId: string
    apiKeySecret: string
    apiKeyPrefix: string
  }
  notifications: {
    notificationId: string
    notificationTitle: string
    notificationBody: string
    notificationPrimaryActionId: string
    notificationTitleVarSecret: string
    notificationBodyVarSecret: string
    notificationDataSecret: string
    notificationVendorPushSecret: string
    notificationPreferenceTypeId: string
    pushDeliveryId: string
    pushTitle: string
    pushBody: string
    pushTokenSnapshotSecret: string
    pushLastErrorSecret: string
    pushHashSecret: string
    pushDataSecret: string
    pushExtraOptionSecret: string
  }
}

export type TenantSharedDeviceFixture = {
  id: string
  deviceClientId: string
  pushTokenSecret: string
}

export type UnresolvedPhoneCallFixture = {
  callId: string
  participantId: string
  externalCallId: string
  participantName: string
  participantEmail: string
  providerTokenSecret: string
  recordingUrl: string
}

function nextSuffix(): string {
  return randomUUID().replaceAll('-', '').slice(0, 10)
}

export type CleanupCallback = (request: APIRequestContext) => Promise<unknown>

export async function seedTenantReturnWaveFixtures(
  request: APIRequestContext,
  superToken: string,
  org: OrgRef,
  label: string,
  cleanup: CleanupCallback[],
): Promise<WaveOrgFixtureBundle> {
  const suffix = nextSuffix()
  const writePaths: ModuleWritePathRecord[] = []
  const secretSentinels: string[] = []
  const isolationNeedles: string[] = []

  // =========================================================================
  // 0. CRM + Attachments (HTTP)
  // =========================================================================
  const firstName = `First${suffix}`
  const lastName = `Last${suffix}`
  const displayName = `GDPRWave ${label} Person ${suffix}`
  const primaryEmail = `gdprwave.${label}.${suffix}@example.com`
  const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
    token: superToken,
    selectedOrgId: org.id,
    data: { firstName, lastName, displayName, primaryEmail },
  })
  const personBody = await readJsonSafe<{ id?: string; entityId?: string; personId?: string }>(personRes)
  expect(personRes.ok(), `POST /api/customers/people (${label}) failed: ${JSON.stringify(personBody)}`).toBeTruthy()
  const personId = personBody?.id ?? personBody?.entityId ?? personBody?.personId ?? ''
  expect(personId).toBeTruthy()
  cleanup.unshift(async (cleanupRequest) => {
    await apiRequestWithSelectedOrg(cleanupRequest, 'DELETE', `/api/customers/people?id=${encodeURIComponent(personId)}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })
  writePaths.push({ moduleId: 'customers', writePath: 'http' })

  const orderComment = `gdprwave-order-comment-${label}-${suffix}`
  const orderMetaSecret = `OMITTED_ORDER_META_${label}_${suffix}`
  const orderRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
    token: superToken,
    selectedOrgId: org.id,
    data: {
      currencyCode: 'EUR',
      customerEntityId: personId,
      comments: orderComment,
      metadata: { internalWebhookSecret: orderMetaSecret },
      lines: [
        {
          currencyCode: 'EUR',
          quantity: 1,
          name: `GDPRWave Line ${suffix}`,
          unitPriceNet: 100,
          unitPriceGross: 123,
        },
      ],
    },
  })
  const orderBody = await readJsonSafe<{ id?: string; orderId?: string }>(orderRes)
  expect(orderRes.ok(), `POST /api/sales/orders (${label}) failed: ${JSON.stringify(orderBody)}`).toBeTruthy()
  const orderId = orderBody?.id ?? orderBody?.orderId ?? ''
  expect(orderId).toBeTruthy()
  cleanup.unshift(async (cleanupRequest) => {
    await apiRequestWithSelectedOrg(cleanupRequest, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })
  writePaths.push({ moduleId: 'sales', writePath: 'http' })
  secretSentinels.push(orderMetaSecret)
  isolationNeedles.push(personId, primaryEmail, orderId, orderComment)

  const partitionId = randomUUID()
  const partitionCode = `qa_gdpr17w_${label}_${suffix}`
  await withClient((c) =>
    c.query(
      `insert into attachment_partitions
         (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
       values ($1, $2, 'QA GDPR 017 Wave', 'local', '{}'::jsonb, false, false, $3, $4, now(), now())`,
      [partitionId, partitionCode, org.tenantId, org.id],
    ),
  )
  cleanup.unshift(() => withClient((c) => c.query('delete from attachment_partitions where id = $1', [partitionId])))
  const attachmentFileName = `gdpr-wave-${label}-${suffix}.txt`
  const attachmentBytes = Buffer.from(`gdpr-wave-attachment-bytes-${label}-${suffix}`, 'utf8')
  const attachment = await uploadAttachmentFixture(request, superToken, {
    selectedOrgId: org.id,
    entityId: 'attachments:library',
    partitionCode,
    recordId: personId,
    fileName: attachmentFileName,
    mimeType: 'text/plain',
    buffer: attachmentBytes,
  })
  cleanup.unshift(async (cleanupRequest) => {
    await apiRequestWithSelectedOrg(cleanupRequest, 'DELETE', `/api/attachments?id=${attachment.id}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })
  writePaths.push({ moduleId: 'attachments', writePath: 'http' })
  isolationNeedles.push(attachment.id, attachmentBytes.toString('utf8'))

  // =========================================================================
  // 1. Staff + Portal (auth, customer_accounts, staff — HTTP)
  // =========================================================================
  const staffRoleName = `qa-gdpr17-role-${label}-${suffix}`
  const staffEmail = `staff.${label}.${suffix}@example.com`
  const staffPassword = `StaffPass!${suffix}9`
  const staffRoleId = await createRoleFixture(request, superToken, { name: staffRoleName, tenantId: org.tenantId })
  cleanup.unshift((cleanupRequest) => deleteRoleIfExists(cleanupRequest, superToken, staffRoleId))
  await setRoleAclFeatures(request, superToken, {
    roleId: staffRoleId,
    features: [...WAVE_STAFF_FEATURES],
    organizations: [org.id],
  })

  const portalEmail = `portal.${label}.${suffix}@example.com`
  const portalDisplayName = `Portal User ${label} ${suffix}`
  const portalPassword = `PortalPass!${suffix}9`

  const [staffUserId, portalRes] = await Promise.all([
    createUserFixture(request, superToken, {
      email: staffEmail,
      password: staffPassword,
      organizationId: org.id,
      roles: [staffRoleId],
    }),
    apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        email: portalEmail,
        password: portalPassword,
        displayName: portalDisplayName,
      },
    }),
  ])
  cleanup.unshift((cleanupRequest) => deleteUserIfExists(cleanupRequest, superToken, staffUserId))
  const portalBody = await readJsonSafe<{ user?: { id?: string }; id?: string }>(portalRes)
  expect(portalRes.status(), `POST /api/customer_accounts/admin/users (${label}) failed: ${JSON.stringify(portalBody)}`).toBe(201)
  const portalUserId = portalBody?.user?.id ?? portalBody?.id ?? ''
  expect(portalUserId).toBeTruthy()
  cleanup.unshift(async (cleanupRequest) => {
    await apiRequestWithSelectedOrg(cleanupRequest, 'DELETE', `/api/customer_accounts/admin/users/${portalUserId}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })

  // Real login creates an auth:session row (credential_table exemption)
  const staffToken = await getAuthToken(request, staffEmail, staffPassword)
  const sidebarGroupLabelSecret = `OMITTED_SIDEBAR_GROUP_LABEL_${label}_${suffix}`
  const sidebarRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/auth/sidebar/preferences', {
    token: staffToken,
    selectedOrgId: org.id,
    data: {
      version: 1,
      groupOrder: ['customers'],
      hiddenItems: ['example'],
      groupLabels: { customers: sidebarGroupLabelSecret },
    },
  })
  expect(sidebarRes.ok(), `PUT /api/auth/sidebar/preferences (${label}) failed (${sidebarRes.status()})`).toBeTruthy()
  cleanup.unshift(() =>
    withClient((c) => c.query('delete from user_sidebar_preferences where user_id = $1', [staffUserId])),
  )
  writePaths.push({ moduleId: 'auth', writePath: 'http' })
  secretSentinels.push(sidebarGroupLabelSecret)
  isolationNeedles.push(staffUserId, staffEmail)

  // Real portal login attempts to seed customer_user_sessions (credential_table exemption)
  await request.post('/api/customer_accounts/login', {
    data: { email: portalEmail, password: portalPassword, tenantId: org.tenantId },
  })
  writePaths.push({ moduleId: 'customer_accounts', writePath: 'http' })
  isolationNeedles.push(portalUserId, portalEmail)

  const teamMemberDisplayName = `Staff Member ${label} ${suffix}`
  const teamMemberRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/staff/team-members', {
    token: superToken,
    selectedOrgId: org.id,
    data: { displayName: teamMemberDisplayName, userId: staffUserId },
  })
  const teamMemberBody = await readJsonSafe<{ id?: string }>(teamMemberRes)
  expect(teamMemberRes.status(), `POST /api/staff/team-members (${label}) failed: ${JSON.stringify(teamMemberBody)}`).toBe(201)
  const teamMemberId = teamMemberBody?.id ?? ''
  expect(teamMemberId).toBeTruthy()
  cleanup.unshift(async (cleanupRequest) => {
    await apiRequestWithSelectedOrg(cleanupRequest, 'DELETE', `/api/staff/team-members?id=${encodeURIComponent(teamMemberId)}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })

  const leaveNote = `Encrypted leave note ${label} ${suffix}`
  const leaveDecisionComment = `Encrypted leave decision ${label} ${suffix}`
  const leaveRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/staff/leave-requests', {
    token: superToken,
    selectedOrgId: org.id,
    data: {
      memberId: teamMemberId,
      timezone: 'UTC',
      startDate: '2026-08-01',
      endDate: '2026-08-02',
      note: leaveNote,
    },
  })
  const leaveBody = await readJsonSafe<{ id?: string }>(leaveRes)
  expect(leaveRes.status(), `POST /api/staff/leave-requests (${label}) failed: ${JSON.stringify(leaveBody)}`).toBe(201)
  const leaveRequestId = leaveBody?.id ?? ''
  expect(leaveRequestId).toBeTruthy()
  const acceptRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/staff/leave-requests/accept', {
    token: superToken,
    selectedOrgId: org.id,
    data: { id: leaveRequestId, decisionComment: leaveDecisionComment },
  })
  expect(acceptRes.ok(), `POST /api/staff/leave-requests/accept (${label}) failed (${acceptRes.status()})`).toBeTruthy()
  cleanup.unshift(() => withClient((c) => c.query('delete from staff_leave_requests where id = $1', [leaveRequestId])))
  writePaths.push({ moduleId: 'staff', writePath: 'http' })
  isolationNeedles.push(teamMemberId, leaveRequestId, leaveNote, leaveDecisionComment)

  // =========================================================================
  // 2. Parallel Wave Batch: Checkout/Cart/Promotions, Forms/Dict/Workflows,
  //    Communication, Devices/Integrations/API Keys, Notifications/Push
  // =========================================================================

  // --- Wave 2: Checkout, Cart, Promotions ---
  const checkoutCartPromise = (async () => {
    const checkoutLinkName = `GDPRWave Checkout ${label} ${suffix}`
    const checkoutTermsTitle = `Terms ${label} ${suffix}`
    const checkoutGatewaySecret = `OMITTED_CHECKOUT_GATEWAY_SECRET_${label}_${suffix}`
    const checkoutDraftPassword = `CheckoutLinkSecret!${suffix}`

    const [activeLinkRes, draftLinkRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/checkout/links', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          name: checkoutLinkName,
          pricingMode: 'fixed',
          fixedPriceAmount: 42,
          fixedPriceCurrencyCode: 'EUR',
          gatewayProviderKey: 'mock',
          gatewaySettings: { internalSecret: checkoutGatewaySecret },
          legalDocuments: {
            terms: {
              title: checkoutTermsTitle,
              markdown: `Terms markdown ${suffix}`,
              required: true,
            },
          },
          status: 'active',
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/checkout/links', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          name: `GDPRWave Protected Draft ${label} ${suffix}`,
          pricingMode: 'fixed',
          fixedPriceAmount: 19,
          fixedPriceCurrencyCode: 'EUR',
          gatewayProviderKey: 'mock',
          password: checkoutDraftPassword,
          status: 'draft',
        },
      }),
    ])
    const activeLinkBody = await readJsonSafe<{ id?: string; slug?: string }>(activeLinkRes)
    expect(activeLinkRes.status(), `POST /api/checkout/links active (${label}) failed: ${JSON.stringify(activeLinkBody)}`).toBe(201)
    const checkoutLinkId = activeLinkBody?.id ?? ''
    expect(checkoutLinkId).toBeTruthy()
    const draftLinkBody = await readJsonSafe<{ id?: string }>(draftLinkRes)
    expect(draftLinkRes.status(), `POST /api/checkout/links draft (${label}) failed: ${JSON.stringify(draftLinkBody)}`).toBe(201)
    const checkoutDraftLinkId = draftLinkBody?.id ?? ''
    expect(checkoutDraftLinkId).toBeTruthy()

    const checkoutTxEmail = `checkout.${label}.${suffix}@example.com`
    const checkoutTxCustomSecret = `OMITTED_CHECKOUT_CUSTOM_FIELD_${label}_${suffix}`
    const checkoutTxMarkdownHashSecret = `OMITTED_CHECKOUT_MD_HASH_${label}_${suffix}`
    const checkoutTxIdempotencySecret = `OMITTED_CHECKOUT_IDEM_${label}_${suffix}`
    const checkoutTransactionId = randomUUID()
    const acceptedAt = new Date().toISOString()

    // Seed transaction with explicit unreviewed custom_data key + markdownHash + idempotency_key
    // so GDPR leaf allowlisting and omissions are proven live against real DB rows.
    await withClient((c) =>
      c.query(
        `insert into checkout_transactions
           (id, organization_id, tenant_id, link_id, status, amount, currency_code, idempotency_key,
            first_name, last_name, email, phone, customer_data, accepted_legal_consents, created_at, updated_at)
         values ($1, $2, $3, $4, 'completed', 42, 'EUR', $5, $6, $7, $8, '+48500100200', $9::jsonb, $10::jsonb, now(), now())`,
        [
          checkoutTransactionId,
          org.id,
          org.tenantId,
          checkoutLinkId,
          checkoutTxIdempotencySecret,
          firstName,
          lastName,
          checkoutTxEmail,
          JSON.stringify({
            firstName,
            email: checkoutTxEmail,
            unreviewedMerchantSecret: checkoutTxCustomSecret,
          }),
          JSON.stringify({
            terms: {
              title: checkoutTermsTitle,
              required: true,
              acceptedAt,
              markdownHash: checkoutTxMarkdownHashSecret,
            },
          }),
        ],
      ),
    )
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from checkout_transactions where id = $1', [checkoutTransactionId])
        await c.query('delete from checkout_links where id in ($1, $2)', [checkoutLinkId, checkoutDraftLinkId])
      }),
    )
    writePaths.push({
      moduleId: 'checkout',
      writePath: 'http+sql',
      note: 'checkout_links created via POST /api/checkout/links; checkout_transactions seeded via SQL to populate accepted_legal_consents.markdownHash and unreviewed customer_data leaves deterministically',
    })
    secretSentinels.push(
      checkoutGatewaySecret,
      checkoutDraftPassword,
      checkoutTxCustomSecret,
      checkoutTxMarkdownHashSecret,
      checkoutTxIdempotencySecret,
    )
    isolationNeedles.push(checkoutLinkId, checkoutTransactionId, checkoutTxEmail)

    // Cart: no admin HTTP write API (POST /api/cart/current binds from storefront Host + buyer session)
    const cartId = randomUUID()
    const cartEmail = `cart.${label}.${suffix}@example.com`
    const cartNote = `Cart note ${label} ${suffix}`
    const cartTokenHashSecret = `OMITTED_CART_TOKEN_HASH_${label}_${suffix}`
    const cartBuyerDigestSecret = `OMITTED_CART_BUYER_DIGEST_${label}_${suffix}`
    const cartMetaSecret = `OMITTED_CART_META_${label}_${suffix}`
    const cartUnreviewedTotalSecret = `OMITTED_CART_TOTAL_KEY_${label}_${suffix}`
    await withClient((c) =>
      c.query(
        `insert into carts
           (id, organization_id, tenant_id, token_hash, channel, kind, status, currency_code, locale,
            customer_id, customer_user_id, email, customer_group_ids, tax_mode, buyer_digest,
            totals, totals_computed_at, requires_approval, note, metadata, last_activity_at, expires_at, created_at, updated_at)
         values ($1, $2, $3, $4, 'storefront', 'basket', 'active', 'EUR', 'en',
                 $5, $6, $7, '[]'::jsonb, 'gross', $8,
                 $9::jsonb, now(), false, $10, $11::jsonb, now(), now() + interval '7 days', now(), now())`,
        [
          cartId,
          org.id,
          org.tenantId,
          cartTokenHashSecret,
          personId,
          portalUserId,
          cartEmail,
          cartBuyerDigestSecret,
          JSON.stringify({ grandTotalGrossAmount: 123, unreviewedTotalKey: cartUnreviewedTotalSecret }),
          cartNote,
          JSON.stringify({ internalCartSecret: cartMetaSecret }),
        ],
      ),
    )
    cleanup.unshift(() => withClient((c) => c.query('delete from carts where id = $1', [cartId])))
    writePaths.push({
      moduleId: 'cart',
      writePath: 'sql_fallback',
      note: 'POST /api/cart/current requires storefront Host + buyer session; no admin write route exists',
    })
    secretSentinels.push(cartTokenHashSecret, cartBuyerDigestSecret, cartMetaSecret, cartUnreviewedTotalSecret)
    isolationNeedles.push(cartId, cartEmail, cartNote)

    // Promotions (HTTP)
    const promotionName = `GDPRWave Promo ${label} ${suffix}`
    const promotionCodeValue = `GW${suffix.toUpperCase()}`
    const [promoRes, codeRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions', {
        token: superToken,
        selectedOrgId: org.id,
        data: { name: promotionName, order: 1, active: true },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions/codes', {
        token: superToken,
        selectedOrgId: org.id,
        data: { name: `GDPRWave Code ${suffix}`, type: 'static', code: promotionCodeValue, usage: 'unlimited', active: true },
      }),
    ])
    expect(promoRes.status(), `POST /api/promotions (${label}) failed`).toBe(201)
    expect(codeRes.status(), `POST /api/promotions/codes (${label}) failed`).toBe(201)
    const promotionId = (await readJsonSafe<{ id?: string }>(promoRes))?.id ?? ''
    const promotionCodeId = (await readJsonSafe<{ id?: string }>(codeRes))?.id ?? ''
    expect(promotionId).toBeTruthy()
    expect(promotionCodeId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from promotion_codes where id = $1', [promotionCodeId])
        await c.query('delete from promotions where id = $1', [promotionId])
      }),
    )
    writePaths.push({ moduleId: 'promotions', writePath: 'http' })
    isolationNeedles.push(promotionId, promotionCodeId, promotionCodeValue)

    return {
      checkoutLinkId,
      checkoutLinkName,
      checkoutTermsTitle,
      checkoutGatewaySecret,
      checkoutDraftLinkId,
      checkoutDraftPassword,
      checkoutTransactionId,
      checkoutTxEmail,
      checkoutTxCustomSecret,
      checkoutTxMarkdownHashSecret,
      checkoutTxIdempotencySecret,
      cartId,
      cartEmail,
      cartNote,
      cartTokenHashSecret,
      cartBuyerDigestSecret,
      cartMetaSecret,
      cartUnreviewedTotalSecret,
      promotionId,
      promotionName,
      promotionCodeId,
      promotionCodeValue,
    }
  })()

  // --- Wave 3: Dictionaries, Forms, Workflows (all HTTP) ---
  const formsDictWorkflowPromise = (async () => {
    const dictionaryId = await createDictionary(request, superToken, org.id)
    cleanup.unshift((cleanupRequest) => deleteDictionary(cleanupRequest, superToken, org.id, dictionaryId))
    const dictionaryEntryValue = `val_${label}_${suffix}`
    const dictionaryEntryLabel = `Label ${label} ${suffix}`
    const dictEntryRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/dictionaries/${dictionaryId}/entries`, {
      token: superToken,
      selectedOrgId: org.id,
      data: { value: dictionaryEntryValue, label: dictionaryEntryLabel },
    })
    const dictEntryBody = await readJsonSafe<{ id?: string }>(dictEntryRes)
    expect(dictEntryRes.status(), `POST /api/dictionaries/${dictionaryId}/entries (${label}) failed: ${JSON.stringify(dictEntryBody)}`).toBe(201)
    const dictionaryEntryId = dictEntryBody?.id ?? ''
    expect(dictionaryEntryId).toBeTruthy()
    writePaths.push({ moduleId: 'dictionaries', writePath: 'http' })
    isolationNeedles.push(dictionaryId, dictionaryEntryId, dictionaryEntryValue)

    // Forms: form + version + publish + distribution (with allowed completion.title + omitted passthrough) + invitation + public start
    const formKey = `qa-gdpr17-form-${label}-${suffix}`
    const formName = `GDPRWave Form ${label} ${suffix}`
    const createFormRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
      token: superToken,
      selectedOrgId: org.id,
      data: { key: formKey, name: formName, defaultLocale: 'en', supportedLocales: ['en'] },
    })
    expect(createFormRes.status(), `POST /api/forms (${label}) failed`).toBe(201)
    const formId = (await readJsonSafe<{ id?: string }>(createFormRes))?.id ?? ''
    expect(formId).toBeTruthy()

    const forkRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/fork`, {
      token: superToken,
      selectedOrgId: org.id,
      data: {},
    })
    expect(forkRes.status(), `POST /api/forms/${formId}/versions/fork (${label}) failed`).toBe(201)
    const formVersionId = (await readJsonSafe<{ versionId?: string }>(forkRes))?.versionId ?? ''
    expect(formVersionId).toBeTruthy()

    const patchVerRes = await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/${formId}/versions/${formVersionId}`, {
      token: superToken,
      selectedOrgId: org.id,
      data: { jsonSchema: buildMinimalFormSchema() },
    })
    expect(patchVerRes.ok(), `PATCH /api/forms/${formId}/versions/${formVersionId} (${label}) failed`).toBeTruthy()

    const publishRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/${formVersionId}/publish`, {
      token: superToken,
      selectedOrgId: org.id,
      data: {},
    })
    expect(publishRes.status(), `POST publish form (${label}) failed`).toBe(200)

    const formCompletionTitle = `Thank you ${label} ${suffix}`
    const formDistPassthroughSecret = `OMITTED_FORM_DIST_PASSTHROUGH_${label}_${suffix}`
    const distRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/distributions`, {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        mode: 'personal',
        defaultLocale: 'en',
        settings: {
          completion: { title: formCompletionTitle },
          unreviewedPassthroughSecret: formDistPassthroughSecret,
        },
      },
    })
    expect(distRes.status(), `POST /api/forms/${formId}/distributions (${label}) failed`).toBe(201)
    const formDistributionId = (await readJsonSafe<{ id?: string }>(distRes))?.id ?? ''
    expect(formDistributionId).toBeTruthy()

    const formInvitationEmail = `forminvite.${label}.${suffix}@example.com`
    const formInvitationName = `Form Invitee ${label} ${suffix}`
    const invRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/distributions/${formDistributionId}/invitations`, {
      token: superToken,
      selectedOrgId: org.id,
      data: { recipients: [{ email: formInvitationEmail, name: formInvitationName }] },
    })
    expect(invRes.status(), `POST form invitation (${label}) failed`).toBe(201)
    const invBody = await readJsonSafe<{ invitations?: Array<{ id: string; rawToken?: string }> }>(invRes)
    const invitation = invBody?.invitations?.[0]
    expect(invitation?.id).toBeTruthy()
    const formInvitationId = invitation!.id
    const formInvitationRawToken = invitation?.rawToken ?? ''

    // Start a real submission via POST /api/forms/public/start so forms_form_submission,
    // forms_form_submission_revision (with envelope-encrypted bytea data), and forms_encryption_key exist live.
    let formSubmissionId: string | null = null
    if (formInvitationRawToken) {
      const startRes = await request.post('/api/forms/public/start', {
        data: { token: formInvitationRawToken },
      })
      expect(startRes.status(), `POST /api/forms/public/start (${label}) failed`).toBe(201)
      const startBody = await readJsonSafe<{ submission?: { id?: string } }>(startRes)
      formSubmissionId = startBody?.submission?.id ?? null
      expect(formSubmissionId).toBeTruthy()
    }

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from forms_invitation where distribution_id = $1', [formDistributionId])
        if (formSubmissionId) {
          await c.query('delete from forms_form_access_audit where submission_id = $1', [formSubmissionId])
          await c.query('delete from forms_form_submission_actor where submission_id = $1', [formSubmissionId])
          await c.query('delete from forms_form_submission_revision where submission_id = $1', [formSubmissionId])
          await c.query('delete from forms_form_submission where id = $1', [formSubmissionId])
        }
        await c.query('delete from forms_distribution where id = $1', [formDistributionId])
        await c.query('delete from forms_form_version where form_id = $1', [formId])
        await c.query('delete from forms_form where id = $1', [formId])
        await c.query('delete from forms_encryption_key where organization_id = $1', [org.id])
      }),
    )
    writePaths.push({ moduleId: 'forms', writePath: 'http' })
    secretSentinels.push(formDistPassthroughSecret)
    if (formInvitationRawToken) secretSentinels.push(formInvitationRawToken)
    isolationNeedles.push(formId, formKey, formInvitationId, formInvitationEmail)

    // Workflows (HTTP)
    const workflowId = `qa-gdpr17-wf-${label}-${suffix}`
    const workflowName = `GDPRWave Workflow ${label} ${suffix}`
    const workflowCategory = `gdpr-wave-${label}`
    const workflowContextSecret = `OMITTED_WF_CONTEXT_SECRET_${label}_${suffix}`
    const workflowLabelSecret = `OMITTED_WF_LABEL_SECRET_${label}_${suffix}`

    const defRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/definitions', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        workflowId,
        workflowName,
        version: 1,
        enabled: true,
        metadata: { category: workflowCategory },
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            { transitionId: 't-start-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
          ],
        },
      },
    })
    const defBody = await readJsonSafe<{ data?: { id?: string } }>(defRes)
    expect(defRes.status(), `POST /api/workflows/definitions (${label}) failed: ${JSON.stringify(defBody)}`).toBe(201)
    const workflowDefinitionId = defBody?.data?.id ?? ''
    expect(workflowDefinitionId).toBeTruthy()

    const instRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/instances', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        workflowId,
        initialContext: { secretPayload: workflowContextSecret },
        metadata: {
          entityType: 'customers:person',
          entityId: personId,
          labels: { privateTag: workflowLabelSecret },
        },
      },
    })
    const instBody = await readJsonSafe<{ data?: { instance?: { id?: string }; id?: string } }>(instRes)
    expect(instRes.status(), `POST /api/workflows/instances (${label}) failed: ${JSON.stringify(instBody)}`).toBe(201)
    const workflowInstanceId = instBody?.data?.instance?.id ?? instBody?.data?.id ?? ''
    expect(workflowInstanceId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from workflow_events where workflow_instance_id = $1', [workflowInstanceId])
        await c.query('delete from step_instances where workflow_instance_id = $1', [workflowInstanceId])
        await c.query('delete from workflow_instances where id = $1', [workflowInstanceId])
        await c.query('delete from workflow_definitions where id = $1', [workflowDefinitionId])
      }),
    )
    writePaths.push({ moduleId: 'workflows', writePath: 'http' })
    secretSentinels.push(workflowContextSecret, workflowLabelSecret)
    isolationNeedles.push(workflowDefinitionId, workflowId, workflowInstanceId)

    return {
      dictionaryId,
      dictionaryEntryId,
      dictionaryEntryValue,
      dictionaryEntryLabel,
      formId,
      formKey,
      formName,
      formVersionId,
      formDistributionId,
      formCompletionTitle,
      formDistPassthroughSecret,
      formInvitationId,
      formInvitationEmail,
      formInvitationName,
      formInvitationRawToken,
      formSubmissionId,
      workflowDefinitionId,
      workflowId,
      workflowName,
      workflowCategory,
      workflowInstanceId,
      workflowContextSecret,
      workflowLabelSecret,
    }
  })()

  // --- Wave 4: Communication (messages, communication_channels, phone_calls, inbox_ops) ---
  const communicationPromise = (async () => {
    const messageSubject = `GDPRWave Message ${label} ${suffix}`
    const messageBody = `Safe message body ${label} ${suffix}`
    const messagePrimaryActionId = `ack-${suffix}`
    const messageActionLabelSecret = `OMITTED_MSG_ACTION_CMD_${label}_${suffix}`
    const msgRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/messages', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        subject: messageSubject,
        body: messageBody,
        recipients: [{ userId: staffUserId, type: 'to' }],
        objects: [{ entityModule: 'customers', entityType: 'person', entityId: personId }],
        actionData: {
          primaryActionId: messagePrimaryActionId,
          actions: [{ id: messagePrimaryActionId, label: messageActionLabelSecret }],
        },
      },
    })
    const msgBody = await readJsonSafe<{ id?: string }>(msgRes)
    expect(msgRes.status(), `POST /api/messages (${label}) failed: ${JSON.stringify(msgBody)}`).toBe(201)
    const messageId = msgBody?.id ?? ''
    expect(messageId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from message_objects where message_id = $1', [messageId])
        await c.query('delete from message_recipients where message_id = $1', [messageId])
        await c.query('delete from messages where id = $1', [messageId])
      }),
    )
    writePaths.push({ moduleId: 'messages', writePath: 'http' })
    secretSentinels.push(messageActionLabelSecret)
    isolationNeedles.push(messageId, messageSubject)

    // communication_channels: connect + ingest via test-seed API (SQL fallback if unavailable),
    // plus system_email_deliveries row (no non-provider HTTP write API) to verify body/attachment omission.
    const channelDisplayName = `Mailbox ${label} ${suffix}`
    const connectRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/communication_channels/test-seed', {
      token: staffToken,
      selectedOrgId: org.id,
      data: {
        action: 'connect-channel',
        displayName: channelDisplayName,
        externalIdentifier: staffEmail,
      },
    })
    let channelId = ''
    let commWritePath: 'http+sql' | 'sql_fallback' = 'http+sql'
    if (connectRes.status() === 201) {
      channelId = (await readJsonSafe<{ channelId?: string }>(connectRes))?.channelId ?? ''
      expect(channelId).toBeTruthy()
      const ingestRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/communication_channels/test-seed', {
        token: staffToken,
        selectedOrgId: org.id,
        data: {
          action: 'ingest-inbound',
          channelId,
          senderIdentifier: primaryEmail,
          senderDisplayName: displayName,
          subject: `Channel inbound ${label} ${suffix}`,
          body: `Inbound body ${label} ${suffix}`,
          externalMessageId: `ext-msg-${label}-${suffix}`,
          externalConversationId: `ext-conv-${label}-${suffix}`,
        },
      })
      expect(ingestRes.status(), `POST /api/communication_channels/test-seed ingest (${label}) failed`).toBe(201)
    } else {
      commWritePath = 'sql_fallback'
      channelId = randomUUID()
      const convId = randomUUID()
      const extMsgId = randomUUID()
      await withClient(async (c) => {
        await c.query(
          `insert into communication_channels (id, provider_key, channel_type, display_name, user_id, is_active, is_primary, visibility, status, organization_id, tenant_id, created_at, updated_at)
           values ($1, '__test_seed__', 'email', $2, $3, true, false, 'private', 'connected', $4, $5, now(), now())`,
          [channelId, channelDisplayName, staffUserId, org.id, org.tenantId],
        )
        await c.query(
          `insert into external_conversations (id, channel_id, external_conversation_id, subject, contact_person_id, assigned_user_id, organization_id, tenant_id, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())`,
          [convId, channelId, `ext-conv-${label}-${suffix}`, `Channel conv ${label} ${suffix}`, personId, staffUserId, org.id, org.tenantId],
        )
        await c.query(
          `insert into external_messages (id, channel_id, conversation_id, external_message_id, direction, sender_identifier, sender_display_name, organization_id, tenant_id, created_at)
           values ($1, $2, $3, $4, 'inbound', $5, $6, $7, $8, now())`,
          [extMsgId, channelId, convId, `ext-msg-${label}-${suffix}`, primaryEmail, displayName, org.id, org.tenantId],
        )
      })
    }

    const systemEmailDeliveryId = randomUUID()
    const systemEmailRecipient = `sysmail.${label}.${suffix}@example.com`
    const systemEmailSubject = `System Delivery ${label} ${suffix}`
    const systemEmailHtmlSecret = `OMITTED_SYSEMAIL_HTML_RESET_TOKEN_${label}_${suffix}`
    const systemEmailTextSecret = `OMITTED_SYSEMAIL_TEXT_RESET_TOKEN_${label}_${suffix}`
    const systemEmailAttachmentSecret = `OMITTED_SYSEMAIL_ATT_${label}_${suffix}`
    await withClient((c) =>
      c.query(
        `insert into system_email_deliveries
           (id, tenant_id, organization_id, status, attempts, recipient, subject, html_body, text_body, attachments, from_address, from_is_instance_default, provider_key, created_at, updated_at)
         values ($1, $2, $3, 'pending', 1, $4, $5, $6, $7, $8, 'noreply@example.com', true, 'resend', now(), now())`,
        [
          systemEmailDeliveryId,
          org.tenantId,
          org.id,
          systemEmailRecipient,
          systemEmailSubject,
          `<p>Reset: ${systemEmailHtmlSecret}</p>`,
          `Reset: ${systemEmailTextSecret}`,
          JSON.stringify([{ filename: `${systemEmailAttachmentSecret}.pdf` }]),
        ],
      ),
    )
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from system_email_deliveries where id = $1', [systemEmailDeliveryId])
        await c.query('delete from external_messages where channel_id = $1', [channelId])
        await c.query('delete from external_conversations where channel_id = $1', [channelId])
        await c.query('delete from communication_channels where id = $1', [channelId])
      }),
    )
    writePaths.push({
      moduleId: 'communication_channels',
      writePath: commWritePath,
      note: 'channel + inbound via /api/communication_channels/test-seed; system_email_deliveries seeded via SQL to verify pending body/attachment omission',
    })
    secretSentinels.push(systemEmailHtmlSecret, systemEmailTextSecret, systemEmailAttachmentSecret)
    isolationNeedles.push(channelId, systemEmailDeliveryId, systemEmailRecipient)

    // phone_calls: mirrored call (recording_attachment_id set, recording_url NULL) — no HTTP write API
    const phoneCallId = randomUUID()
    const phoneExternalCallId = `ext-call-mirrored-${label}-${suffix}`
    const phoneParticipantId = randomUUID()
    const phoneParticipantName = `Caller ${label} ${suffix}`
    const phoneParticipantEmail = `caller.${label}.${suffix}@example.com`
    const phoneRawSnapshotSecret = `OMITTED_PHONE_RAW_SNAPSHOT_${label}_${suffix}`
    const phoneParticipantMetaSecret = `OMITTED_PHONE_PARTICIPANT_META_${label}_${suffix}`
    await withClient(async (c) => {
      await c.query(
        `insert into phone_calls
           (id, organization_id, tenant_id, provider_key, external_call_id, direction, status, recording_attachment_id, provider_facts, raw_snapshot, ingest_status, created_at, updated_at)
         values ($1, $2, $3, 'tillio', $4, 'inbound', 'completed', $5, $6::jsonb, $7::jsonb, 'complete', now(), now())`,
        [
          phoneCallId,
          org.id,
          org.tenantId,
          phoneExternalCallId,
          attachment.id,
          JSON.stringify({ secretFact: phoneRawSnapshotSecret }),
          JSON.stringify({ providerPayloadSecret: phoneRawSnapshotSecret }),
        ],
      )
      await c.query(
        `insert into phone_call_participants
           (id, organization_id, tenant_id, phone_call_id, role, display_name, email, phone_number, metadata, created_at, updated_at)
         values ($1, $2, $3, $4, 'caller', $5, $6, '+48500200300', $7::jsonb, now(), now())`,
        [
          phoneParticipantId,
          org.id,
          org.tenantId,
          phoneCallId,
          phoneParticipantName,
          phoneParticipantEmail,
          JSON.stringify({ internalMeta: phoneParticipantMetaSecret }),
        ],
      )
    })
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from phone_call_participants where id = $1', [phoneParticipantId])
        await c.query('delete from phone_calls where id = $1', [phoneCallId])
      }),
    )
    writePaths.push({
      moduleId: 'phone_calls',
      writePath: 'sql_fallback',
      note: 'phone_calls exposes GET only; calls are ingested by telephony provider webhooks',
    })
    secretSentinels.push(phoneRawSnapshotSecret, phoneParticipantMetaSecret)
    isolationNeedles.push(phoneCallId, phoneExternalCallId, phoneParticipantEmail)

    // inbox_ops: seed inbox_emails with thread_messages + metadata (omitted in gdpr_return)
    const inboxEmailId = randomUUID()
    const inboxSubject = `Inbox Ops ${label} ${suffix}`
    const inboxSenderEmail = `inbox.${label}.${suffix}@example.com`
    const inboxThreadSecret = `OMITTED_INBOX_THREAD_MSG_${label}_${suffix}`
    const inboxMetaSecret = `OMITTED_INBOX_META_${label}_${suffix}`
    await withClient((c) =>
      c.query(
        `insert into inbox_emails
           (id, forwarded_by_address, to_address, subject, received_at, status, is_active, thread_messages, metadata, organization_id, tenant_id, created_at, updated_at)
         values ($1, $2, 'ops@example.com', $3, now(), 'processed', true, $4::jsonb, $5::jsonb, $6, $7, now(), now())`,
        [
          inboxEmailId,
          inboxSenderEmail,
          inboxSubject,
          JSON.stringify([{ from: inboxSenderEmail, body: inboxThreadSecret }]),
          JSON.stringify({ rawHeaders: inboxMetaSecret }),
          org.id,
          org.tenantId,
        ],
      ),
    )
    cleanup.unshift(() => withClient((c) => c.query('delete from inbox_emails where id = $1', [inboxEmailId])))
    writePaths.push({
      moduleId: 'inbox_ops',
      writePath: 'sql_fallback',
      note: 'POST /api/inbox_ops/extract requires LLM/webhook flow; seeded inbox_emails with thread_messages & metadata via SQL',
    })
    secretSentinels.push(inboxThreadSecret, inboxMetaSecret)
    isolationNeedles.push(inboxEmailId, inboxSubject, inboxSenderEmail)

    return {
      messageId,
      messageSubject,
      messageBody,
      messagePrimaryActionId,
      messageActionLabelSecret,
      channelId,
      channelDisplayName,
      systemEmailDeliveryId,
      systemEmailRecipient,
      systemEmailSubject,
      systemEmailHtmlSecret,
      systemEmailTextSecret,
      systemEmailAttachmentSecret,
      phoneCallId,
      phoneExternalCallId,
      phoneParticipantId,
      phoneParticipantName,
      phoneParticipantEmail,
      phoneRawSnapshotSecret,
      phoneParticipantMetaSecret,
      inboxEmailId,
      inboxSubject,
      inboxSenderEmail,
      inboxThreadSecret,
      inboxMetaSecret,
    }
  })()

  // --- Wave 5: Devices, Integrations, API Keys (HTTP + SQL for integration_logs) ---
  const devicesIntegrationsPromise = (async () => {
    const deviceClientId = `qa-gdpr17-dev-${label}-${suffix}`
    const devicePushTokenSecret = `OMITTED_DEVICE_PUSH_TOKEN_${label}_${suffix}`
    const devRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/devices/admin/devices', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        userId: staffUserId,
        deviceId: deviceClientId,
        platform: 'ios',
        locale: 'en-US',
        pushProvider: 'fcm',
        pushToken: devicePushTokenSecret,
      },
    })
    const devBody = await readJsonSafe<{ id?: string }>(devRes)
    expect(devRes.status(), `POST /api/devices/admin/devices (${label}) failed: ${JSON.stringify(devBody)}`).toBe(201)
    const deviceId = devBody?.id ?? ''
    expect(deviceId).toBeTruthy()
    cleanup.unshift(() => withClient((c) => c.query('delete from user_devices where id = $1', [deviceId])))
    writePaths.push({ moduleId: 'devices', writePath: 'http' })
    secretSentinels.push(devicePushTokenSecret)
    isolationNeedles.push(deviceId, deviceClientId)

    // Integrations: state + credentials via real HTTP API; integration_logs via SQL (no HTTP write API)
    const integrationId = 'gateway_stripe'
    const integrationSecretKey = `sk_test_OMITTED_STRIPE_${label}_${suffix}`
    const integrationWebhookSecret = `whsec_OMITTED_STRIPE_${label}_${suffix}`
    const [stateRes, credsRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'PUT', `/api/integrations/${integrationId}/state`, {
        token: superToken,
        selectedOrgId: org.id,
        data: { isEnabled: true },
      }),
      apiRequestWithSelectedOrg(request, 'PUT', `/api/integrations/${integrationId}/credentials`, {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          credentials: {
            publishableKey: `pk_test_${label}_${suffix}`,
            secretKey: integrationSecretKey,
            webhookSecret: integrationWebhookSecret,
          },
        },
      }),
    ])
    expect(stateRes.ok(), `PUT /api/integrations/${integrationId}/state (${label}) failed (${stateRes.status()})`).toBeTruthy()
    expect(credsRes.ok(), `PUT /api/integrations/${integrationId}/credentials (${label}) failed (${credsRes.status()})`).toBeTruthy()

    const integrationLogId = randomUUID()
    const integrationLogCode = `qa_sync_err_${label}_${suffix}`
    const integrationLogMessageSecret = `OMITTED_INTEGRATION_LOG_MSG_${label}_${suffix}`
    const integrationLogPayloadSecret = `OMITTED_INTEGRATION_LOG_PAYLOAD_${label}_${suffix}`
    await withClient((c) =>
      c.query(
        `insert into integration_logs
           (id, integration_id, level, message, code, payload, organization_id, tenant_id, created_at)
         values ($1, $2, 'error', $3, $4, $5::json, $6, $7, now())`,
        [
          integrationLogId,
          integrationId,
          integrationLogMessageSecret,
          integrationLogCode,
          JSON.stringify({ rawProviderError: integrationLogPayloadSecret }),
          org.id,
          org.tenantId,
        ],
      ),
    )
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from integration_logs where id = $1', [integrationLogId])
        await c.query('delete from integration_credentials where organization_id = $1 and integration_id = $2', [org.id, integrationId])
        await c.query('delete from integration_states where organization_id = $1 and integration_id = $2', [org.id, integrationId])
      }),
    )
    writePaths.push({
      moduleId: 'integrations',
      writePath: 'http+sql',
      note: 'integration_states and integration_credentials written via PUT /api/integrations/gateway_stripe/{state,credentials}; integration_logs seeded via SQL (read-only API)',
    })
    secretSentinels.push(integrationSecretKey, integrationWebhookSecret, integrationLogMessageSecret, integrationLogPayloadSecret)
    isolationNeedles.push(integrationLogId, integrationLogCode)

    // API Keys (HTTP — whole table policy-exempt credential_table; use staffToken scoped to org.id)
    const apiKeyRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/api_keys/keys', {
      token: staffToken,
      selectedOrgId: org.id,
      data: {
        name: `GDPRWave Key ${label} ${suffix}`,
        organizationId: org.id,
        roles: [],
      },
    })
    const apiKeyBody = await readJsonSafe<{ id?: string; secret?: string; keyPrefix?: string }>(apiKeyRes)
    expect(apiKeyRes.status(), `POST /api/api_keys/keys (${label}) failed: ${JSON.stringify(apiKeyBody)}`).toBe(201)
    const apiKeyId = apiKeyBody?.id ?? ''
    const apiKeySecret = apiKeyBody?.secret ?? ''
    const apiKeyPrefix = apiKeyBody?.keyPrefix ?? ''
    expect(apiKeyId).toBeTruthy()
    expect(apiKeySecret).toBeTruthy()
    cleanup.unshift(() => withClient((c) => c.query('delete from api_keys where id = $1', [apiKeyId])))
    writePaths.push({ moduleId: 'api_keys', writePath: 'http' })
    secretSentinels.push(apiKeySecret)
    if (apiKeyPrefix) secretSentinels.push(apiKeyPrefix)

    return {
      deviceId,
      deviceClientId,
      devicePushTokenSecret,
      integrationId,
      integrationSecretKey,
      integrationWebhookSecret,
      integrationLogId,
      integrationLogCode,
      integrationLogMessageSecret,
      integrationLogPayloadSecret,
      apiKeyId,
      apiKeySecret,
      apiKeyPrefix,
    }
  })()

  // --- Wave 6: Notifications (HTTP) + Push Notifications (SQL fallback) ---
  const notificationsPromise = (async () => {
    const notificationTitle = `GDPRWave Alert ${label} ${suffix}`
    const notificationBody = `Alert body ${label} ${suffix}`
    const notificationPrimaryActionId = `open-${suffix}`
    const notificationTitleVarSecret = `OMITTED_NOTIF_TITLE_VAR_${label}_${suffix}`
    const notificationBodyVarSecret = `OMITTED_NOTIF_BODY_VAR_${label}_${suffix}`
    const notificationDataSecret = `OMITTED_NOTIF_DATA_${label}_${suffix}`
    const notificationVendorPushSecret = `OMITTED_NOTIF_VENDOR_PUSH_${label}_${suffix}`
    const notificationPreferenceTypeId = `qa.gdpr17.${label}.${suffix}`

    const [notifRes, prefRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/notifications', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          recipientUserId: staffUserId,
          type: 'system.test',
          title: notificationTitle,
          body: notificationBody,
          severity: 'warning',
          primaryActionId: notificationPrimaryActionId,
          actions: [{ id: notificationPrimaryActionId, label: 'Open', href: '/backend' }],
          titleVariables: { secretTitleKey: notificationTitleVarSecret },
          bodyVariables: { secretBodyKey: notificationBodyVarSecret },
          data: { internalKey: notificationDataSecret },
          pushOptions: {
            sound: 'chime',
            badge: 3,
            vendorExtraSecret: notificationVendorPushSecret,
          },
        },
      }),
      apiRequestWithSelectedOrg(request, 'PUT', '/api/notifications/preferences', {
        token: staffToken,
        selectedOrgId: org.id,
        data: { preferences: [{ notificationTypeId: notificationPreferenceTypeId, channel: 'in_app', enabled: false }] },
      }),
    ])
    const notifBody = await readJsonSafe<{ id?: string }>(notifRes)
    expect(notifRes.status(), `POST /api/notifications (${label}) failed: ${JSON.stringify(notifBody)}`).toBe(201)
    expect(prefRes.ok(), `PUT /api/notifications/preferences (${label}) failed (${prefRes.status()})`).toBeTruthy()
    const notificationId = notifBody?.id ?? ''
    expect(notificationId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from notifications where id = $1', [notificationId])
        await c.query('delete from notification_preferences where user_id = $1', [staffUserId])
      }),
    )
    writePaths.push({ moduleId: 'notifications', writePath: 'http' })
    secretSentinels.push(
      notificationTitleVarSecret,
      notificationBodyVarSecret,
      notificationDataSecret,
      notificationVendorPushSecret,
    )
    isolationNeedles.push(notificationId, notificationTitle, notificationBody)

    const { deviceId } = await devicesIntegrationsPromise
    const pushDeliveryId = randomUUID()
    const pushTitle = `Push Title ${label} ${suffix}`
    const pushBody = `Push Body ${label} ${suffix}`
    const pushTokenSnapshotSecret = `OMITTED_PUSH_TOK_SNAP_${label}_${suffix}`
    const pushLastErrorSecret = `OMITTED_PUSH_LAST_ERR_${label}_${suffix}`
    const pushHashSecret = `OMITTED_PUSH_TOKEN_HASH_${label}_${suffix}`
    const pushDataSecret = `OMITTED_PUSH_PAYLOAD_DATA_${label}_${suffix}`
    const pushExtraOptionSecret = `OMITTED_PUSH_EXTRA_OPT_${label}_${suffix}`
    await withClient((c) =>
      c.query(
        `insert into push_notification_deliveries
           (id, tenant_id, organization_id, notification_id, notification_type_id, user_device_id, user_id,
            provider, token_snapshot, silent, status, attempts, last_error, payload, provider_response, created_at, updated_at)
         values ($1, $2, $3, $4, 'system.test', $5, $6,
                 'fcm', $7, false, 'sent', 1, $8, $9::json, $10::json, now(), now())`,
        [
          pushDeliveryId,
          org.tenantId,
          org.id,
          notificationId,
          deviceId,
          staffUserId,
          pushTokenSnapshotSecret,
          pushLastErrorSecret,
          JSON.stringify({
            title: pushTitle,
            body: pushBody,
            silent: false,
            options: { sound: 'ping', vendorExtraKey: pushExtraOptionSecret },
            data: { secretPayloadKey: pushDataSecret },
          }),
          JSON.stringify({ sentTokenGeneration: { hash: pushHashSecret } }),
        ],
      ),
    )
    cleanup.unshift(() =>
      withClient((c) => c.query('delete from push_notification_deliveries where id = $1', [pushDeliveryId])),
    )
    writePaths.push({
      moduleId: 'push_notifications',
      writePath: 'sql_fallback',
      note: 'POST /api/push_notifications/custom-send requires active external FCM/APNs push provider channel',
    })
    secretSentinels.push(
      pushTokenSnapshotSecret,
      pushLastErrorSecret,
      pushHashSecret,
      pushDataSecret,
      pushExtraOptionSecret,
    )
    isolationNeedles.push(pushDeliveryId, pushTitle)

    return {
      notificationId,
      notificationTitle,
      notificationBody,
      notificationPrimaryActionId,
      notificationTitleVarSecret,
      notificationBodyVarSecret,
      notificationDataSecret,
      notificationVendorPushSecret,
      notificationPreferenceTypeId,
      pushDeliveryId,
      pushTitle,
      pushBody,
      pushTokenSnapshotSecret,
      pushLastErrorSecret,
      pushHashSecret,
      pushDataSecret,
      pushExtraOptionSecret,
    }
  })()

  const [checkoutCart, formsDictWorkflow, communication, devicesIntegrations, notifications] = await Promise.all([
    checkoutCartPromise,
    formsDictWorkflowPromise,
    communicationPromise,
    devicesIntegrationsPromise,
    notificationsPromise,
  ])

  return {
    label,
    suffix,
    org,
    writePaths,
    secretSentinels,
    isolationNeedles,
    crm: {
      personId,
      firstName,
      lastName,
      displayName,
      primaryEmail,
      orderId,
      orderComment,
      orderMetaSecret,
      attachmentId: attachment.id,
      attachmentFileName,
      attachmentBytes,
    },
    staffPortal: {
      staffRoleId,
      staffRoleName,
      staffUserId,
      staffEmail,
      staffPassword,
      sidebarGroupLabelSecret,
      portalUserId,
      portalEmail,
      portalDisplayName,
      portalPassword,
      teamMemberId,
      teamMemberDisplayName,
      leaveRequestId,
      leaveNote,
      leaveDecisionComment,
    },
    checkoutCart,
    formsDictWorkflow,
    communication,
    devicesIntegrations,
    notifications,
  }
}

/**
 * Seeds a tenant-shared (`organization_id IS NULL`) `user_devices` row so tests can verify
 * that organization-scoped runs exclude null-org rows (reporting them in `excludedTenantShared`)
 * while tenant-scoped runs export them cleanly without leaking `push_token`.
 */
export async function seedTenantSharedDeviceFixture(
  tenantId: string,
  userId: string,
  cleanup: CleanupCallback[],
): Promise<TenantSharedDeviceFixture> {
  const suffix = nextSuffix()
  const id = randomUUID()
  const deviceClientId = `qa-gdpr17-tenant-shared-${suffix}`
  const pushTokenSecret = `OMITTED_SHARED_PUSH_TOKEN_${suffix}`
  await withClient((c) =>
    c.query(
      `insert into user_devices
         (id, tenant_id, organization_id, user_id, device_id, platform, locale, push_provider, push_token, last_seen_at, created_at, updated_at)
       values ($1, $2, null, $3, $4, 'web', 'en-US', 'fcm', $5, now(), now(), now())`,
      [id, tenantId, userId, deviceClientId, pushTokenSecret],
    ),
  )
  cleanup.unshift(() => withClient((c) => c.query('delete from user_devices where id = $1', [id])))
  return { id, deviceClientId, pushTokenSecret }
}

/**
 * Seeds a real provider-only `phone_calls` record (`recording_url` set with provider access token,
 * `recording_attachment_id IS NULL`) that triggers the live `phone_calls.provider_recordings`
 * unresolved external-object source guard under `profile: 'gdpr_return'`.
 */
export async function seedUnresolvedProviderPhoneCall(
  org: OrgRef,
  cleanup: CleanupCallback[],
): Promise<UnresolvedPhoneCallFixture> {
  const suffix = nextSuffix()
  const callId = randomUUID()
  const participantId = randomUUID()
  const externalCallId = `ext-call-provider-only-${suffix}`
  const participantName = `ProviderOnly Caller ${suffix}`
  const participantEmail = `provideronly.${suffix}@example.com`
  const providerTokenSecret = `PROVIDER_RECORDING_ACCESS_TOKEN_${suffix}`
  const recordingUrl = `https://telephony.example.invalid/recordings/${callId}.mp3?token=${providerTokenSecret}`
  await withClient(async (c) => {
    await c.query(
      `insert into phone_calls
         (id, organization_id, tenant_id, provider_key, external_call_id, direction, status, recording_url, recording_attachment_id, ingest_status, created_at, updated_at)
       values ($1, $2, $3, 'tillio', $4, 'outbound', 'completed', $5, null, 'complete', now(), now())`,
      [callId, org.id, org.tenantId, externalCallId, recordingUrl],
    )
    await c.query(
      `insert into phone_call_participants
         (id, organization_id, tenant_id, phone_call_id, role, display_name, email, phone_number, created_at, updated_at)
       values ($1, $2, $3, $4, 'callee', $5, $6, '+48500300400', now(), now())`,
      [participantId, org.id, org.tenantId, callId, participantName, participantEmail],
    )
  })
  cleanup.unshift(() =>
    withClient(async (c) => {
      await c.query('delete from phone_call_participants where id = $1', [participantId])
      await c.query('delete from phone_calls where id = $1', [callId])
    }),
  )
  return {
    callId,
    participantId,
    externalCallId,
    participantName,
    participantEmail,
    providerTokenSecret,
    recordingUrl,
  }
}
