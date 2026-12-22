/** @jest-environment node */

const createJob = jest.fn(async () => ({ id: '22222222-2222-4222-8222-222222222222' }))
const enqueue = jest.fn(async () => undefined)
const failJob = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'progressService' ? { createJob, failJob } : null),
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const resolveOrganizationScopeForRequest = jest.fn()
  return {
    resolveOrganizationScopeForRequest,
    resolveAuthorizedOrganizationIdForRequest: jest.fn(
      async (args: { auth?: { orgId?: string | null } | null }) => {
        const scope = await resolveOrganizationScopeForRequest(args)
        return scope?.selectedId ?? args.auth?.orgId ?? null
      },
    ),
  }
})

jest.mock('../../lib/bulkDelete', () => ({
  CATALOG_PRODUCT_BULK_DELETE_QUEUE: 'catalog-product-bulk-delete',
  getCatalogQueue: jest.fn(() => ({ enqueue })),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { QueuePublicationTimeoutError } from '@open-mercato/queue/publication'
import { getCatalogQueue } from '../../lib/bulkDelete'
import { CATALOG_BULK_ENQUEUE_TIMEOUT_MS } from '../../lib/enqueueBulkJob'
import { POST } from '../bulk-delete/route'

function request(body: unknown) {
  return new Request('http://localhost/api/catalog/products/bulk-delete', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

describe('catalog bulk-delete route — organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createJob.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222' })
  })

  it('scopes the progress job and queued payload to the selected organization, not the home organization', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-selected',
      filterIds: ['org-selected'],
      allowedIds: ['org-home', 'org-selected'],
      tenantId: 'tenant-1',
    })

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-selected',
        organizationIds: ['org-selected'],
      }),
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({
          organizationId: 'org-selected',
          organizationIds: ['org-selected'],
          tenantId: 'tenant-1',
        }),
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('scopes the job to the organization the dispatcher authorized when the home organization is not allowed', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
    })
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockResolvedValueOnce('org-b')

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-b' }),
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ organizationId: 'org-b', tenantId: 'tenant-1' }),
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it.each(['construction', 'enqueue'])('fails the progress job and answers 500 when queue %s fails', async (failure) => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue(null)
    const queueError = new Error('[internal] broker detail')
    if (failure === 'construction') {
      jest.mocked(getCatalogQueue).mockImplementationOnce(() => { throw queueError })
    } else {
      enqueue.mockRejectedValueOnce(queueError)
    }

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      progressJobId: '22222222-2222-4222-8222-222222222222',
      message: 'The bulk operation could not be queued',
    })
    expect(failJob).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      {
        errorMessage: 'The bulk operation could not be queued',
        nonRestartable: true,
        onlyFromPending: true,
        meta: { enqueueOutcome: 'failed' },
      },
      { tenantId: 'tenant-1', organizationId: 'org-home', organizationIds: ['org-home'], userId: 'user-1' },
    )
  })

  it('records an uncertain non-restartable failure and answers 500 when enqueue times out', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue(null)
    enqueue.mockRejectedValueOnce(new QueuePublicationTimeoutError(CATALOG_BULK_ENQUEUE_TIMEOUT_MS))

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      progressJobId: '22222222-2222-4222-8222-222222222222',
      message: 'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
    })
    expect(failJob).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      {
        errorMessage: 'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
        nonRestartable: true,
        onlyFromPending: true,
        meta: { enqueueOutcome: 'uncertain' },
      },
      { tenantId: 'tenant-1', organizationId: 'org-home', organizationIds: ['org-home'], userId: 'user-1' },
    )
  })

  it('still answers with the progress job id when marking it failed also throws', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue(null)
    enqueue.mockRejectedValueOnce(new Error('[internal] broker detail'))
    failJob.mockRejectedValueOnce(new Error('[internal] database detail'))

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      progressJobId: '22222222-2222-4222-8222-222222222222',
      message: 'The bulk operation could not be queued',
    })
  })

  it('uses tenant-wide null organization scope when no organization is selected', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    })

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      {
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: null,
        userId: 'user-1',
      },
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: {
          tenantId: 'tenant-1',
          organizationId: null,
          organizationIds: null,
          userId: 'user-1',
        },
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('clears stale/cross-tenant auth.orgId for a superadmin with a tenant override and no selected org (#7927)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-2',
      actorTenantId: 'tenant-1',
      orgId: 'org-from-tenant-1',
      isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-2',
    })

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(resolveAuthorizedOrganizationIdForRequest).not.toHaveBeenCalled()
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      {
        tenantId: 'tenant-2',
        organizationId: null,
        organizationIds: null,
        userId: 'superadmin-1',
      },
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: {
          tenantId: 'tenant-2',
          organizationId: null,
          organizationIds: null,
          userId: 'superadmin-1',
        },
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('refuses with 422 when the selected organization was rejected by the resolver', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-home',
      filterIds: ['org-home'],
      allowedIds: ['org-home'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(422)
    expect(createJob).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('forwards parent and descendant filterIds when deleting under a parent organization (#7927)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-parent',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-parent',
      filterIds: ['org-parent', 'org-child'],
      allowedIds: ['org-parent', 'org-child', 'org-other'],
      tenantId: 'tenant-1',
    })

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-parent',
        organizationIds: ['org-parent', 'org-child'],
      }),
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: 'org-parent',
          organizationIds: ['org-parent', 'org-child'],
        }),
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('forwards all allowed organizationIds for a non-superadmin in All organizations (#7927)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: ['org-home', 'org-b', 'org-b-child'],
      allowedIds: ['org-home', 'org-b', 'org-b-child'],
      tenantId: 'tenant-1',
    })
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockResolvedValueOnce('org-home')

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-home',
        organizationIds: ['org-home', 'org-b', 'org-b-child'],
      }),
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: 'org-home',
          organizationIds: ['org-home', 'org-b', 'org-b-child'],
        }),
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('allows superadmin with auth.orgId=null in All organizations and scopes the job to the resolved tenant (#7927)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-2',
    })

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(resolveAuthorizedOrganizationIdForRequest).not.toHaveBeenCalled()
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      {
        tenantId: 'tenant-2',
        organizationId: null,
        organizationIds: null,
        userId: 'superadmin-1',
      },
    )
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: {
          tenantId: 'tenant-2',
          organizationId: null,
          organizationIds: null,
          userId: 'superadmin-1',
        },
      }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('uses orgScope.selectedId for a superadmin selecting a parent org when auth.orgId differs (#7927)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'org-other',
      isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-parent',
      filterIds: ['org-parent', 'org-child'],
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockResolvedValueOnce('org-other')

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      {
        tenantId: 'tenant-1',
        organizationId: 'org-parent',
        organizationIds: ['org-parent', 'org-child'],
        userId: 'superadmin-1',
      },
    )
  })

  it('refuses with 403 when resolved filterIds is explicitly empty (#7927)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
      isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockResolvedValueOnce('org-home')

    const response = await POST(request({
      confirm: true,
      ids: ['11111111-1111-4111-8111-111111111111'],
      scope: 'selected',
    }))

    expect(response.status).toBe(403)
    expect(createJob).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
})
