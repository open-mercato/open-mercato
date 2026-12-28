/** @jest-environment node */

const createRequestContainer = jest.fn()
const getCustomerAuthFromRequest = jest.fn()
const parseUploadBody = jest.fn()
const storeUpload = jest.fn()
const removeUpload = jest.fn()
const emFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => getCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: typeof emFindOne }, entity: unknown, where: unknown, options: unknown) =>
    em.findOne(entity, where, options),
}))

jest.mock('../api/attachment-helpers', () => {
  const actual = jest.requireActual('../api/attachment-helpers')
  return {
    ...actual,
    parseUploadBody: (...args: unknown[]) => parseUploadBody(...args),
  }
})

import { POST as uploadAttachment } from '../api/form-submissions/[id]/attachments/route'
import { DELETE as deleteAttachment } from '../api/form-submissions/[id]/attachments/[attachmentId]/route'
import { FormSubmission, FormSubmissionActor, FormVersion } from '../data/entities'
import { AttachmentServiceError } from '../services/attachment-service'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { RolePolicyService } from '../services/role-policy-service'

const submissionId = '00000000-0000-4000-8000-000000000010'
const attachmentId = '00000000-0000-4000-8000-000000000020'
const auth = {
  sub: '00000000-0000-4000-8000-000000000004',
  orgId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
}

const pinnedVersion = {
  id: 'version-pinned',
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
      multi_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-multiple': true,
        'x-om-editable-by': ['patient', 'clinician'],
      },
      shared_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['clinician'],
        'x-om-visible-to': ['patient', 'clinician'],
      },
      private_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['clinician'],
        'x-om-visible-to': ['clinician'],
      },
    },
  },
  uiSchema: {},
}

let actorRow: { role: string | null } | null = { role: 'patient' }

function uploadRequest(): Request {
  return new Request(`http://test/api/forms/form-submissions/${submissionId}/attachments`, { method: 'POST' })
}

function deleteRequest(subId = submissionId, attId = attachmentId): Request {
  return new Request(`http://test/api/forms/form-submissions/${subId}/attachments/${attId}`, { method: 'DELETE' })
}

describe('Forms authenticated attachment upload route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    actorRow = { role: 'patient' }
    getCustomerAuthFromRequest.mockResolvedValue(auth)
    parseUploadBody.mockResolvedValue({
      fieldKey: 'public_scan',
      filename: 'scan.png',
      contentType: 'image/png',
      bytes: Buffer.from('scan'),
    })
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === FormSubmissionActor) return actorRow
      if (entity === FormSubmission) return { id: submissionId, formVersionId: pinnedVersion.id }
      if (entity === FormVersion) return pinnedVersion
      return null
    })
    storeUpload.mockResolvedValue({ id: 'attachment-1', filename: 'scan.png', contentType: 'image/png', sizeBytes: 4 })
    removeUpload.mockResolvedValue({ id: attachmentId, fieldKey: 'public_scan' })
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return { findOne: emFindOne }
        if (name === 'formVersionCompiler') return new FormVersionCompiler()
        if (name === 'formsRolePolicyService') return new RolePolicyService()
        if (name === 'formsAttachmentService') return { storeUpload, removeUpload }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    })
  })

  it.each(['shared_scan', 'private_scan'])(
    'AC-1: rejects an upload to %s, a field the actor role cannot edit, before storage',
    async (fieldKey) => {
      parseUploadBody.mockResolvedValue({ fieldKey, filename: 'x.png', contentType: 'image/png', bytes: Buffer.from('x') })

      const response = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
      expect(storeUpload).not.toHaveBeenCalled()
    },
  )

  it('AC-1: fails closed when the actor row carries no role', async () => {
    actorRow = { role: null }

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })

    expect(response.status).toBe(404)
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('AC-2: stores an upload to a field the actor role can edit', async () => {
    const response = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })

    expect(response.status).toBe(201)
    expect(storeUpload).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      submissionId,
      fieldKey: 'public_scan',
      uploadedBy: auth.sub,
      multiple: false,
    }))
  })

  it('forwards x-om-multiple and maps INVALID_STATUS / TOO_MANY_FILES to 422', async () => {
    parseUploadBody.mockResolvedValueOnce({
      fieldKey: 'multi_scan',
      filename: 'scan-2.png',
      contentType: 'image/png',
      bytes: Buffer.from('scan-2'),
    })
    const multi = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })
    expect(multi.status).toBe(201)
    expect(storeUpload).toHaveBeenCalledWith(expect.objectContaining({
      fieldKey: 'multi_scan',
      multiple: true,
    }))

    storeUpload.mockRejectedValueOnce(new AttachmentServiceError('INVALID_STATUS', 'Submission is already submitted.', 422))
    const submitted = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })
    expect(submitted.status).toBe(422)
    expect(await submitted.json()).toEqual({
      error: 'INVALID_STATUS',
      message: 'Submission is already submitted.',
    })

    storeUpload.mockRejectedValueOnce(new AttachmentServiceError('TOO_MANY_FILES', 'Submission has reached the maximum.', 422))
    const capped = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })
    expect(capped.status).toBe(422)
    expect(await capped.json()).toEqual({
      error: 'TOO_MANY_FILES',
      message: 'Submission has reached the maximum.',
    })
  })

  it('AC-2: still rejects a caller without an active actor row', async () => {
    actorRow = null

    const response = await uploadAttachment(uploadRequest() as never, { params: { id: submissionId } })

    expect(response.status).toBe(403)
    expect(storeUpload).not.toHaveBeenCalled()
  })

  it('DELETE soft-removes an attachment for an active actor with role write guard and validates UUIDs', async () => {
    const ok = await deleteAttachment(deleteRequest() as never, {
      params: { id: submissionId, attachmentId },
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ id: attachmentId, removed: true })
    expect(removeUpload).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      submissionId,
      attachmentId,
      canWriteField: expect.any(Function),
    }))
    const canWriteField = removeUpload.mock.calls[0][0].canWriteField as (fieldKey: string) => boolean
    expect(canWriteField('public_scan')).toBe(true)
    expect(canWriteField('shared_scan')).toBe(false)
    expect(canWriteField('private_scan')).toBe(false)

    // Invalid UUIDs fail closed with 404 before resolving container.
    const badAtt = await deleteAttachment(deleteRequest(submissionId, 'not-a-uuid') as never, {
      params: { id: submissionId, attachmentId: 'not-a-uuid' },
    })
    expect(badAtt.status).toBe(404)

    // Non-actor caller is rejected with 403.
    actorRow = null
    const forbidden = await deleteAttachment(deleteRequest() as never, {
      params: { id: submissionId, attachmentId },
    })
    expect(forbidden.status).toBe(403)

    // Submitted status maps to 422 INVALID_STATUS.
    actorRow = { role: 'patient' }
    removeUpload.mockRejectedValueOnce(new AttachmentServiceError('INVALID_STATUS', 'Submission is already submitted.', 422))
    const submitted = await deleteAttachment(deleteRequest() as never, {
      params: { id: submissionId, attachmentId },
    })
    expect(submitted.status).toBe(422)
    expect(await submitted.json()).toEqual({
      error: 'INVALID_STATUS',
      message: 'Submission is already submitted.',
    })
  })
})
