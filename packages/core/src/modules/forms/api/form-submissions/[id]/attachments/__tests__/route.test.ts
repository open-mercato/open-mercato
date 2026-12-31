/** @jest-environment node */

const createRequestContainer = jest.fn()
const getCustomerAuthFromRequest = jest.fn()
const parseUploadBody = jest.fn()
const storeUpload = jest.fn()
const emFindOne = jest.fn()
const findOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => getCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('../../../../attachment-helpers', () => {
  const actual = jest.requireActual('../../../../attachment-helpers')
  return {
    ...actual,
    parseUploadBody: (...args: unknown[]) => parseUploadBody(...args),
  }
})

import { POST as uploadAttachment } from '../route'
import { FormSubmission, FormSubmissionActor, FormVersion } from '../../../../../data/entities'
import { FormVersionCompiler } from '../../../../../services/form-version-compiler'
import { RolePolicyService } from '../../../../../services/role-policy-service'

const SUBMISSION_ID = '00000000-0000-4000-8000-000000000010'
const USER_ID = '00000000-0000-4000-8000-000000000004'
const ORG_ID = '00000000-0000-4000-8000-000000000001'
const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000099'
const TENANT_ID = '00000000-0000-4000-8000-000000000002'
const OTHER_TENANT_ID = '00000000-0000-4000-8000-000000000088'

const auth = {
  sub: USER_ID,
  orgId: ORG_ID,
  tenantId: TENANT_ID,
}

type SubmissionRow = {
  id: string
  organizationId: string
  tenantId: string
  formVersionId: string
  deletedAt: Date | null
}

type ActorRow = {
  submissionId: string
  organizationId: string
  userId: string
  role: string | null
  revokedAt: Date | null
  deletedAt: Date | null
}

const pinnedVersion = {
  id: '00000000-0000-4000-8000-000000000020',
  organizationId: ORG_ID,
  tenantId: TENANT_ID,
  updatedAt: new Date('2026-10-01T00:00:00Z'),
  schema: {
    type: 'object',
    'x-om-roles': ['patient', 'clinician'],
    properties: {
      public_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['patient', 'clinician'],
      },
      readonly_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['clinician'],
        'x-om-visible-to': ['patient', 'clinician'],
      },
    },
  },
  uiSchema: {},
}

let submissions: SubmissionRow[]
let actors: ActorRow[]
let versions: Array<typeof pinnedVersion>

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value)
}

function queryTable(entity: unknown, where: Record<string, unknown>) {
  if (entity === FormSubmission) {
    return submissions.find((row) => matchesWhere(row as unknown as Record<string, unknown>, where)) ?? null
  }
  if (entity === FormSubmissionActor) {
    return actors.find((row) => matchesWhere(row as unknown as Record<string, unknown>, where)) ?? null
  }
  if (entity === FormVersion) {
    return versions.find((row) => matchesWhere(row as unknown as Record<string, unknown>, where)) ?? null
  }
  return null
}

function uploadRequest(id: string = SUBMISSION_ID): Request {
  return new Request(`http://test/api/forms/form-submissions/${id}/attachments`, { method: 'POST' })
}

describe('POST /api/forms/form-submissions/[id]/attachments tenant scoping (#13650)', () => {
  const em = { findOne: emFindOne }

  beforeEach(() => {
    jest.clearAllMocks()
    submissions = [
      {
        id: SUBMISSION_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        formVersionId: pinnedVersion.id,
        deletedAt: null,
      },
    ]
    actors = [
      {
        submissionId: SUBMISSION_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        role: 'patient',
        revokedAt: null,
        deletedAt: null,
      },
    ]
    versions = [pinnedVersion]

    getCustomerAuthFromRequest.mockResolvedValue(auth)
    parseUploadBody.mockResolvedValue({
      fieldKey: 'public_scan',
      filename: 'scan.png',
      contentType: 'image/png',
      bytes: Buffer.from('scan'),
    })
    emFindOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) =>
      queryTable(entity, where),
    )
    findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) =>
      queryTable(entity, where),
    )
    storeUpload.mockResolvedValue({
      id: 'attachment-1',
      filename: 'scan.png',
      contentType: 'image/png',
      sizeBytes: 4,
    })
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'formVersionCompiler') return new FormVersionCompiler()
        if (name === 'formsRolePolicyService') return new RolePolicyService()
        if (name === 'formsAttachmentService') return { storeUpload }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    })
  })

  it('scopes submission and actor lookups through findOneWithDecryption with organizationId and tenantId', async () => {
    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(201)
    expect(findOneWithDecryption).toHaveBeenNthCalledWith(
      1,
      em,
      FormSubmission,
      {
        id: SUBMISSION_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      },
      undefined,
      { organizationId: ORG_ID, tenantId: TENANT_ID },
    )
    expect(findOneWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      FormSubmissionActor,
      {
        submissionId: SUBMISSION_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        revokedAt: null,
        deletedAt: null,
      },
      undefined,
      { organizationId: ORG_ID, tenantId: TENANT_ID },
    )
    expect(emFindOne).not.toHaveBeenCalledWith(FormSubmissionActor, expect.anything())
    expect(storeUpload).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: SUBMISSION_ID,
      fieldKey: 'public_scan',
      uploadedBy: USER_ID,
    }))
  })

  it('ignores an active cross-tenant actor row even when organizationId matches', async () => {
    submissions = [
      {
        id: SUBMISSION_ID,
        organizationId: ORG_ID,
        tenantId: OTHER_TENANT_ID,
        formVersionId: pinnedVersion.id,
        deletedAt: null,
      },
    ]

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      FormSubmission,
      {
        id: SUBMISSION_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      },
      undefined,
      { organizationId: ORG_ID, tenantId: TENANT_ID },
    )
    expect(emFindOne).not.toHaveBeenCalled()
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('ignores an actor row when the submission belongs to another organization', async () => {
    submissions = [
      {
        id: SUBMISSION_ID,
        organizationId: OTHER_ORG_ID,
        tenantId: TENANT_ID,
        formVersionId: pinnedVersion.id,
        deletedAt: null,
      },
    ]

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('ignores a soft-deleted submission even if an active actor row exists', async () => {
    submissions[0].deletedAt = new Date('2026-10-02T00:00:00Z')

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('returns 403 FORBIDDEN when the in-tenant submission exists but the caller has no active actor row', async () => {
    actors = []

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'FORBIDDEN' })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(2)
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('returns 403 FORBIDDEN when the caller actor row is revoked or soft-deleted', async () => {
    actors = [
      {
        submissionId: SUBMISSION_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        role: 'patient',
        revokedAt: new Date('2026-10-02T00:00:00Z'),
        deletedAt: null,
      },
    ]

    const revokedResponse = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })
    expect(revokedResponse.status).toBe(403)

    actors = [
      {
        submissionId: SUBMISSION_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        role: 'patient',
        revokedAt: null,
        deletedAt: new Date('2026-10-02T00:00:00Z'),
      },
    ]

    const deletedResponse = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })
    expect(deletedResponse.status).toBe(403)
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('returns 401 when customer auth lacks tenantId or orgId', async () => {
    getCustomerAuthFromRequest.mockResolvedValue({ sub: USER_ID, orgId: ORG_ID, tenantId: '' })

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(401)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('returns 404 when the field is not editable by the resolved actor role', async () => {
    parseUploadBody.mockResolvedValue({
      fieldKey: 'readonly_scan',
      filename: 'scan.png',
      contentType: 'image/png',
      bytes: Buffer.from('scan'),
    })

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: SUBMISSION_ID } })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
    expect(storeUpload).not.toHaveBeenCalled()
  })
})
