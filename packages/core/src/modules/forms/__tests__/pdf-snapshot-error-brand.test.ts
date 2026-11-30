import {
  PdfSnapshotServiceError,
  isPdfSnapshotServiceError,
} from '../services/pdf-snapshot-service'

describe('isPdfSnapshotServiceError cross-bundle brand recognition', () => {
  it('recognizes PdfSnapshotServiceError from the same module instance', () => {
    const notFound = new PdfSnapshotServiceError('NOT_FOUND', 'missing', 404)
    const notSubmitted = new PdfSnapshotServiceError('NOT_SUBMITTED', 'draft', 409)
    expect(isPdfSnapshotServiceError(notFound)).toBe(true)
    expect(isPdfSnapshotServiceError(notSubmitted)).toBe(true)
  })

  it('recognizes branded errors created by a separately loaded module copy', () => {
    let SecondCopyError: typeof PdfSnapshotServiceError | undefined
    jest.isolateModules(() => {
      const mod = require('../services/pdf-snapshot-service') as {
        PdfSnapshotServiceError: typeof PdfSnapshotServiceError
      }
      SecondCopyError = mod.PdfSnapshotServiceError
    })
    expect(SecondCopyError).toBeDefined()
    const foreignNotFound = new SecondCopyError!('NOT_FOUND', 'missing', 404)
    const foreignNotSubmitted = new SecondCopyError!('NOT_SUBMITTED', 'draft', 409)

    expect(foreignNotFound instanceof PdfSnapshotServiceError).toBe(false)
    expect(foreignNotSubmitted instanceof PdfSnapshotServiceError).toBe(false)
    expect(isPdfSnapshotServiceError(foreignNotFound)).toBe(true)
    expect(isPdfSnapshotServiceError(foreignNotSubmitted)).toBe(true)
  })

  it('rejects unrelated errors and non-objects', () => {
    expect(isPdfSnapshotServiceError(new Error('unexpected'))).toBe(false)
    expect(isPdfSnapshotServiceError(null)).toBe(false)
    expect(isPdfSnapshotServiceError(undefined)).toBe(false)
    expect(isPdfSnapshotServiceError('NOT_FOUND')).toBe(false)
  })
})
