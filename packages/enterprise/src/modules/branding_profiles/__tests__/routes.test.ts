import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { BrandingLogoAsset, BrandingProfile } from '../data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polishBrandingTranslations from '../i18n/pl.json'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockResolveTranslations = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (...args: unknown[]) => mockResolveTranslations(...args),
}))

import {
  DELETE as deleteProfile,
  GET as getProfile,
  MAX_PROFILE_REQUEST_BYTES,
  PUT as putProfile,
  metadata as profileMetadata,
} from '../api/profile/route'
import {
  GET as getLogo,
  metadata as logoMetadata,
} from '../api/logo/[tenantId]/[variant]/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_B_CHILD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PROFILE_ID = '22222222-2222-4222-8222-222222222222'
const LIGHT_ASSET_ID = '33333333-3333-4333-8333-333333333333'
const DARK_ASSET_ID = '44444444-4444-4444-8444-444444444444'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xDE,
])
const PNG_SHA256 = createHash('sha256').update(PNG_BYTES).digest('hex')

function makeContainer(overrides?: { commandExecute?: jest.Mock }) {
  const commandExecute = overrides?.commandExecute ?? jest.fn()
  const em = {}
  return {
    commandExecute,
    container: {
      resolve: jest.fn((key: string) => {
        if (key === 'em') return em
        if (key === 'commandBus') return { execute: commandExecute }
        if (key === 'rbacService') {
          return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
        }
        throw new Error(`Unexpected resolve: ${key}`)
      }),
    },
  }
}

describe('branding_profiles API routes', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockResolveTranslations.mockResolvedValue({
      locale: 'en',
      dict: {},
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['admin'],
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG_A_ID,
      filterIds: [ORG_A_ID],
      allowedIds: [ORG_A_ID],
      tenantId: TENANT_ID,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn(async () => {}),
    })
  })

  describe('profile route metadata & GET', () => {
    it('exports required RBAC metadata', () => {
      expect(profileMetadata.GET).toEqual({
        requireAuth: true,
        requireFeatures: ['branding_profiles.view'],
      })
      expect(profileMetadata.PUT).toEqual({
        requireAuth: true,
        requireFeatures: ['branding_profiles.manage'],
      })
      expect(profileMetadata.DELETE).toEqual({
        requireAuth: true,
        requireFeatures: ['branding_profiles.manage'],
      })
    })

    it('returns 401 when unauthenticated and 403 when tenantId is missing', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce(null)
      const res401 = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(res401.status).toBe(401)

      mockGetAuthFromRequest.mockResolvedValueOnce({ sub: 'user-1', tenantId: null })
      const res403 = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(res403.status).toBe(403)
    })

    it('returns null profile with platform defaults when tenant has no active profile', async () => {
      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      const res = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({
        profile: null,
        defaults: { productName: 'Open Mercato' },
      })
    })

    it('returns serialized active profile with logo summaries and updatedAt', async () => {
      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      const updatedAt = new Date('2026-12-10T12:00:00.000Z')
      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: PROFILE_ID,
        tenantId: TENANT_ID,
        productName: 'Acme Commerce',
        primaryColor: '#0C71C6',
        accentColor: '#7C3AED',
        logoLightAssetId: LIGHT_ASSET_ID,
        logoDarkAssetId: DARK_ASSET_ID,
        applyToLogin: true,
        applyToPortal: false,
        style: { version: 1, light: { '--primary': '#0C71C6' }, dark: {}, logo: null },
        updatedAt,
      })
      mockFindWithDecryption.mockResolvedValueOnce([
        { id: LIGHT_ASSET_ID, sha256: PNG_SHA256, byteSize: PNG_BYTES.byteLength, mimeType: 'image/png' },
        { id: DARK_ASSET_ID, sha256: 'b'.repeat(64), byteSize: 42, mimeType: 'image/webp' },
      ])

      const res = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.defaults).toEqual({ productName: 'Open Mercato' })
      expect(body.profile).toMatchObject({
        id: PROFILE_ID,
        productName: 'Acme Commerce',
        primaryColor: '#0C71C6',
        accentColor: '#7C3AED',
        applyToLogin: true,
        applyToPortal: false,
        updatedAt: '2026-12-10T12:00:00.000Z',
        logoLight: {
          url: `/api/branding_profiles/logo/${TENANT_ID}/light?v=${PNG_SHA256.slice(0, 16)}`,
          bytes: PNG_BYTES.byteLength,
          mimeType: 'image/png',
        },
        logoDark: {
          url: `/api/branding_profiles/logo/${TENANT_ID}/dark?v=${'b'.repeat(16)}`,
          bytes: 42,
          mimeType: 'image/webp',
        },
      })
    })
  })

  describe('profile route PUT & DELETE', () => {
    it('returns 413 when request exceeds 1 MB', async () => {
      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)

      const resHeader = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          headers: { 'content-length': String(MAX_PROFILE_REQUEST_BYTES + 1) },
          body: '{}',
        }),
      )
      expect(resHeader.status).toBe(413)

      const oversizedBody = JSON.stringify({
        productName: 'a'.repeat(MAX_PROFILE_REQUEST_BYTES + 10),
      })
      const resBody = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          body: oversizedBody,
        }),
      )
      expect(resBody.status).toBe(413)
    })

    it('cancels a streamed request as soon as its byte count exceeds 1 MB', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      const cancel = jest.fn()
      let chunksRead = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksRead += 1
          controller.enqueue(new Uint8Array(chunksRead === 1 ? MAX_PROFILE_REQUEST_BYTES : 1))
          if (chunksRead === 3) controller.close()
        },
        cancel,
      }, { highWaterMark: 0 })
      const init: RequestInit & { duplex: 'half' } = { method: 'PUT', body, duplex: 'half' }
      const request = new Request('http://localhost/api/branding_profiles/profile', init)

      expect(request.headers.has('content-length')).toBe(false)
      expect((await putProfile(request)).status).toBe(413)
      expect(chunksRead).toBe(2)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('localizes field errors on schema validation failure', async () => {
      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockResolveTranslations.mockResolvedValue({
        locale: 'pl',
        translate: createFallbackTranslator(polishBrandingTranslations),
      })

      const res = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          body: JSON.stringify({
            productName: 'Acme',
            primaryColor: 'not-a-hex',
            accentColor: null,
            logoLight: 'not-a-data-url',
            applyToLogin: true,
            applyToPortal: true,
          }),
        }),
      )
      expect(res.status).toBe(422)
      const body = await res.json()
      expect(body).toMatchObject({
        error: polishBrandingTranslations['branding_profiles.errors.invalidPayload'],
        fieldErrors: {
          primaryColor: polishBrandingTranslations['branding_profiles.errors.hexColor'],
          logoLight: polishBrandingTranslations['branding_profiles.errors.logoFormat'],
        },
      })
    })

    it('returns 409 on stale optimistic-lock header for PUT and DELETE', async () => {
      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue({
        id: PROFILE_ID,
        tenantId: TENANT_ID,
        updatedAt: new Date('2026-12-10T12:05:00.000Z'),
      })

      const putRes = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          headers: {
            [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T12:00:00.000Z',
          },
          body: JSON.stringify({
            productName: 'Acme',
            primaryColor: '#0C71C6',
            accentColor: null,
            applyToLogin: true,
            applyToPortal: true,
          }),
        }),
      )
      expect(putRes.status).toBe(409)
      const putBody = await putRes.json()
      expect(putBody.code).toBe('optimistic_lock_conflict')

      const deleteRes = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'DELETE',
          headers: {
            [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T12:00:00.000Z',
          },
        }),
      )
      expect(deleteRes.status).toBe(409)
    })

    it('returns guard response when route mutation guard blocks PUT', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue(null)
      mockRunRouteMutationGuards.mockResolvedValueOnce({
        ok: false,
        errorStatus: 403,
        errorBody: { error: 'Blocked by policy' },
        response: NextResponse.json({ error: 'Blocked by policy' }, { status: 403 }),
      })

      const res = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          body: JSON.stringify({
            productName: 'Acme',
            primaryColor: '#0C71C6',
            accentColor: null,
            applyToLogin: true,
            applyToPortal: true,
          }),
        }),
      )
      expect(res.status).toBe(403)
      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('executes save command, calls runAfterSuccess, and attaches x-om-operation undo header', async () => {
      const runAfterSuccess = jest.fn(async () => {})
      mockRunRouteMutationGuards.mockResolvedValueOnce({
        ok: true,
        runAfterSuccess,
      })
      const savedProfile = {
        id: PROFILE_ID,
        productName: 'Acme',
        primaryColor: '#0C71C6',
        accentColor: null,
        logoLight: null,
        logoDark: null,
        applyToLogin: true,
        applyToPortal: true,
        style: { version: 1, light: {}, dark: {}, logo: null },
        updatedAt: '2026-12-10T12:10:00.000Z',
      }
      const commandExecute = jest.fn(async () => ({
        result: { profile: savedProfile },
        logEntry: {
          id: 'log-1',
          undoToken: 'undo-token-1',
          commandId: 'branding_profiles.profile.save',
          actionLabel: 'Save tenant branding profile',
          resourceKind: 'branding_profiles.profile',
          resourceId: PROFILE_ID,
          createdAt: new Date('2026-12-10T12:10:00.000Z'),
        },
      }))
      const { container } = makeContainer({ commandExecute })
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue(null)

      const res = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          body: JSON.stringify({
            productName: 'Acme',
            primaryColor: '#0C71C6',
            accentColor: null,
            applyToLogin: true,
            applyToPortal: true,
          }),
        }),
      )

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ profile: savedProfile })
      expect(runAfterSuccess).toHaveBeenCalledWith(PROFILE_ID)
      const opMeta = deserializeOperationMetadata(res.headers.get('x-om-operation'))
      expect(opMeta).toMatchObject({
        id: 'log-1',
        undoToken: 'undo-token-1',
        commandId: 'branding_profiles.profile.save',
      })
    })

    it('propagates 422 contrast errors from save command', async () => {
      const commandExecute = jest.fn(async () => {
        throw new CrudHttpError(422, {
          error: 'Contrast failed',
          fieldErrors: { primaryColor: 'Too low' },
          contrast: [{ pair: 'primary/primary-foreground', mode: 'light', ratio: 1.3, required: 4.5, status: 'fail' }],
        })
      })
      const { container } = makeContainer({ commandExecute })
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue(null)

      const res = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'PUT',
          body: JSON.stringify({
            productName: 'Acme',
            primaryColor: '#FFE600',
            primaryForeground: '#FFFFFF',
            accentColor: null,
            applyToLogin: true,
            applyToPortal: true,
          }),
        }),
      )

      expect(res.status).toBe(422)
      const body = await res.json()
      expect(body.fieldErrors?.primaryColor).toBe('Too low')
      expect(body.contrast).toHaveLength(1)
    })

    it('executes reset command on DELETE and attaches undo metadata', async () => {
      const runAfterSuccess = jest.fn(async () => {})
      mockRunRouteMutationGuards.mockResolvedValueOnce({
        ok: true,
        runAfterSuccess,
      })
      const commandExecute = jest.fn(async () => ({
        result: { ok: true, profileId: PROFILE_ID, tenantId: TENANT_ID },
        logEntry: {
          id: 'log-2',
          undoToken: 'undo-token-2',
          commandId: 'branding_profiles.profile.reset',
          actionLabel: 'Reset tenant branding profile',
          resourceKind: 'branding_profiles.profile',
          resourceId: PROFILE_ID,
          createdAt: new Date('2026-12-10T12:15:00.000Z'),
        },
      }))
      const { container } = makeContainer({ commandExecute })
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue({
        id: PROFILE_ID,
        tenantId: TENANT_ID,
        updatedAt: new Date('2026-12-10T12:10:00.000Z'),
      })

      const res = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', {
          method: 'DELETE',
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T12:10:00.000Z' },
        }),
      )

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ ok: true })
      expect(runAfterSuccess).toHaveBeenCalledWith(PROFILE_ID)
      expect(deserializeOperationMetadata(res.headers.get('x-om-operation'))?.undoToken).toBe('undo-token-2')
    })
  })

  describe('profile route authorized organization scope enforcement (#14889)', () => {
    const validPutBody = JSON.stringify({
      productName: 'Acme',
      primaryColor: '#0C71C6',
      accentColor: null,
      applyToLogin: true,
      applyToPortal: true,
    })

    it('fails closed with 403 on missing or mismatched organizationScope.tenantId across GET, PUT, and DELETE', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)

      for (const badTenantId of [null, OTHER_TENANT_ID]) {
        mockResolveOrganizationScopeForRequest.mockResolvedValue({
          selectedId: ORG_A_ID,
          filterIds: [ORG_A_ID],
          allowedIds: [ORG_A_ID],
          tenantId: badTenantId,
        })

        const getRes = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
        expect(getRes.status).toBe(403)
        expect(getRes.headers.get('set-cookie')).toBeNull()

        const putRes = await putProfile(
          new Request('http://localhost/api/branding_profiles/profile', { method: 'PUT', body: validPutBody }),
        )
        expect(putRes.status).toBe(403)

        const deleteRes = await deleteProfile(
          new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
        )
        expect(deleteRes.status).toBe(403)
      }

      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('fails closed with 403 on explicitly empty allowedIds or filterIds across GET, PUT, and DELETE', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)

      const emptyScopes = [
        { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID },
        { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID, selectionRejected: true },
        { selectedId: null, filterIds: [], allowedIds: null, tenantId: TENANT_ID },
      ]

      for (const scope of emptyScopes) {
        mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)

        const getRes = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
        expect(getRes.status).toBe(403)
        expect(getRes.headers.get('set-cookie')).toBeNull()

        const putRes = await putProfile(
          new Request('http://localhost/api/branding_profiles/profile', { method: 'PUT', body: validPutBody }),
        )
        expect(putRes.status).toBe(403)

        const deleteRes = await deleteProfile(
          new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
        )
        expect(deleteRes.status).toBe(403)
      }

      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('returns 403 without expiring om_selected_org when selection is rejected by feature scope', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_A_ID],
        tenantId: TENANT_ID,
        selectionRejected: true,
      })
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

      const getRes = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()

      const putRes = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'PUT', body: validPutBody }),
      )
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()

      const deleteRes = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
      )
      expect(deleteRes.status).toBe(403)
      expect(deleteRes.headers.get('set-cookie')).toBeNull()

      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('returns 422 organization_selection_invalid on selectionRejected and expires om_selected_org on GET only', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_A_ID],
        allowedIds: [ORG_A_ID],
        tenantId: TENANT_ID,
        selectionRejected: true,
      })
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)

      const getRes = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(getRes.status).toBe(422)
      await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(getRes.headers.get('set-cookie')).toContain('Max-Age=0')

      const putRes = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'PUT', body: validPutBody }),
      )
      expect(putRes.status).toBe(422)
      await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(putRes.headers.get('set-cookie')).toBeNull()

      const deleteRes = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
      )
      expect(deleteRes.status).toBe(422)
      await expect(deleteRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(deleteRes.headers.get('set-cookie')).toBeNull()

      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when selectedId is outside allowedIds or filterIds', async () => {
      const { container, commandExecute } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        selectedId: ORG_B_ID,
        filterIds: [ORG_A_ID],
        allowedIds: [ORG_A_ID],
        tenantId: TENANT_ID,
      })

      const getRes = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(getRes.status).toBe(403)

      const putRes = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'PUT', body: validPutBody }),
      )
      expect(putRes.status).toBe(403)

      const deleteRes = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
      )
      expect(deleteRes.status).toBe(403)

      expect(commandExecute).not.toHaveBeenCalled()
    })

    it('passes validated organizationScope and derived org IDs instead of raw auth.orgId to guards and commands', async () => {
      const authorizedScope = {
        selectedId: ORG_B_ID,
        filterIds: [ORG_B_ID, ORG_B_CHILD_ID],
        allowedIds: [ORG_B_ID, ORG_B_CHILD_ID],
        tenantId: TENANT_ID,
      }
      mockGetAuthFromRequest.mockResolvedValue({
        sub: 'user-1',
        tenantId: TENANT_ID,
        orgId: ORG_A_ID,
        roles: ['admin'],
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValue(authorizedScope)

      const savedProfile = {
        id: PROFILE_ID,
        productName: 'Acme',
        primaryColor: '#0C71C6',
        accentColor: null,
        logoLight: null,
        logoDark: null,
        applyToLogin: true,
        applyToPortal: true,
        style: { version: 1, light: {}, dark: {}, logo: null },
        updatedAt: '2026-12-10T12:10:00.000Z',
      }
      const commandExecute = jest.fn()
        .mockResolvedValueOnce({ result: { profile: savedProfile }, logEntry: null })
        .mockResolvedValueOnce({ result: { ok: true, profileId: PROFILE_ID, tenantId: TENANT_ID }, logEntry: null })
      const { container } = makeContainer({ commandExecute })
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue(null)

      const putRes = await putProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'PUT', body: validPutBody }),
      )
      expect(putRes.status).toBe(200)
      expect(mockRunRouteMutationGuards).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          auth: expect.objectContaining({
            userId: 'user-1',
            tenantId: TENANT_ID,
            organizationId: ORG_B_ID,
            organizationScope: authorizedScope,
          }),
        }),
      )
      expect(commandExecute).toHaveBeenNthCalledWith(
        1,
        'branding_profiles.profile.save',
        expect.objectContaining({
          ctx: expect.objectContaining({
            tenantId: TENANT_ID,
            organizationScope: authorizedScope,
            selectedOrganizationId: ORG_B_ID,
            organizationIds: [ORG_B_ID, ORG_B_CHILD_ID],
          }),
        }),
      )

      const deleteRes = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
      )
      expect(deleteRes.status).toBe(200)
      expect(mockRunRouteMutationGuards).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          auth: expect.objectContaining({
            userId: 'user-1',
            tenantId: TENANT_ID,
            organizationId: ORG_B_ID,
            organizationScope: authorizedScope,
          }),
        }),
      )
      expect(commandExecute).toHaveBeenNthCalledWith(
        2,
        'branding_profiles.profile.reset',
        expect.objectContaining({
          ctx: expect.objectContaining({
            tenantId: TENANT_ID,
            organizationScope: authorizedScope,
            selectedOrganizationId: ORG_B_ID,
            organizationIds: [ORG_B_ID, ORG_B_CHILD_ID],
          }),
        }),
      )
    })

    it('keeps organizationId and organizationIds null for unrestricted all-organizations scope without leaking auth.orgId', async () => {
      const allOrgsScope = {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      }
      mockGetAuthFromRequest.mockResolvedValue({
        sub: 'user-1',
        tenantId: TENANT_ID,
        orgId: ORG_A_ID,
        roles: ['admin'],
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValue(allOrgsScope)

      const commandExecute = jest.fn(async () => ({
        result: { ok: true, profileId: null, tenantId: TENANT_ID },
        logEntry: null,
      }))
      const { container } = makeContainer({ commandExecute })
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValue(null)

      const getRes = await getProfile(new Request('http://localhost/api/branding_profiles/profile'))
      expect(getRes.status).toBe(200)

      const deleteRes = await deleteProfile(
        new Request('http://localhost/api/branding_profiles/profile', { method: 'DELETE' }),
      )
      expect(deleteRes.status).toBe(200)
      expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({
            organizationId: null,
            organizationScope: allOrgsScope,
          }),
        }),
      )
      expect(commandExecute).toHaveBeenCalledWith(
        'branding_profiles.profile.reset',
        expect.objectContaining({
          ctx: expect.objectContaining({
            organizationScope: allOrgsScope,
            selectedOrganizationId: null,
            organizationIds: null,
          }),
        }),
      )
    })
  })

  describe('public logo route GET', () => {
    it('exports public metadata (requireAuth: false)', () => {
      expect(logoMetadata.GET).toEqual({ requireAuth: false })
    })

    it('returns 404 for invalid tenantId, invalid variant, inactive tenant, or missing variant', async () => {
      const resBadTenant = await getLogo(
        new Request('http://localhost/api/branding_profiles/logo/not-a-uuid/light'),
        { params: { tenantId: 'not-a-uuid', variant: 'light' } },
      )
      expect(resBadTenant.status).toBe(404)

      const resBadVariant = await getLogo(
        new Request(`http://localhost/api/branding_profiles/logo/${TENANT_ID}/svg`),
        { params: { tenantId: TENANT_ID, variant: 'svg' } },
      )
      expect(resBadVariant.status).toBe(404)

      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockResolvedValueOnce(null) // inactive tenant
      const resInactive = await getLogo(
        new Request(`http://localhost/api/branding_profiles/logo/${TENANT_ID}/light`),
        { params: { tenantId: TENANT_ID, variant: 'light' } },
      )
      expect(resInactive.status).toBe(404)

      mockFindOneWithDecryption
        .mockResolvedValueOnce({ id: TENANT_ID }) // Tenant
        .mockResolvedValueOnce({ id: PROFILE_ID, logoLightAssetId: LIGHT_ASSET_ID, logoDarkAssetId: null }) // Profile
      const resMissingDark = await getLogo(
        new Request(`http://localhost/api/branding_profiles/logo/${TENANT_ID}/dark`),
        { params: { tenantId: TENANT_ID, variant: 'dark' } },
      )
      expect(resMissingDark.status).toBe(404)
    })

    it('serves logo bytes with sandbox headers, ETag, and immutable caching when ?v matches', async () => {
      const { container } = makeContainer()
      mockCreateRequestContainer.mockResolvedValue(container)
      mockFindOneWithDecryption.mockImplementation(async (_em, entity) => {
        if (entity === Tenant) return { id: TENANT_ID }
        if (entity === BrandingProfile) {
          return { id: PROFILE_ID, logoLightAssetId: LIGHT_ASSET_ID, logoDarkAssetId: null }
        }
        if (entity === BrandingLogoAsset) {
          return {
            id: LIGHT_ASSET_ID,
            mimeType: 'image/png',
            contentBase64: PNG_BYTES.toString('base64'),
            sha256: PNG_SHA256,
            byteSize: PNG_BYTES.byteLength,
          }
        }
        return null
      })

      const resImmutable = await getLogo(
        new Request(
          `http://localhost/api/branding_profiles/logo/${TENANT_ID}/light?v=${PNG_SHA256.slice(0, 16)}`,
        ),
        { params: Promise.resolve({ tenantId: TENANT_ID, variant: 'light' }) },
      )
      expect(resImmutable.status).toBe(200)
      expect(resImmutable.headers.get('content-type')).toBe('image/png')
      expect(resImmutable.headers.get('x-content-type-options')).toBe('nosniff')
      expect(resImmutable.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(resImmutable.headers.get('etag')).toBe(`"${PNG_SHA256}"`)
      expect(resImmutable.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      const bodyBytes = Buffer.from(await resImmutable.arrayBuffer())
      expect(bodyBytes.equals(PNG_BYTES)).toBe(true)

      const resShortCache = await getLogo(
        new Request(`http://localhost/api/branding_profiles/logo/${TENANT_ID}/light`),
        { params: { tenantId: TENANT_ID, variant: 'light' } },
      )
      expect(resShortCache.status).toBe(200)
      expect(resShortCache.headers.get('cache-control')).toBe('public, max-age=300')

      const resNotModified = await getLogo(
        new Request(
          `http://localhost/api/branding_profiles/logo/${TENANT_ID}/light?v=${PNG_SHA256.slice(0, 16)}`,
          { headers: { 'if-none-match': `"${PNG_SHA256}"` } },
        ),
        { params: { tenantId: TENANT_ID, variant: 'light' } },
      )
      expect(resNotModified.status).toBe(304)
      expect(resNotModified.headers.get('etag')).toBe(`"${PNG_SHA256}"`)
      expect(resNotModified.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    })
  })
})
