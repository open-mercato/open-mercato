/** @jest-environment node */

const resolveTranslationsMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => resolveTranslationsMock(),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import { contactsImportErrorFallback, translateContactsImportError } from '../contacts-import-messages'

describe('translateContactsImportError', () => {
  beforeEach(() => jest.clearAllMocks())

  it('translates the error code with the English fallback', async () => {
    resolveTranslationsMock.mockResolvedValue({ translate: (key: string) => `t:${key}` })
    await expect(translateContactsImportError('abandoned')).resolves.toBe('t:channel_ms365.contactsImport.errors.abandoned')
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('reports a translation failure and falls back to English', async () => {
    const failure = new Error('i18n down')
    resolveTranslationsMock.mockRejectedValue(failure)
    await expect(translateContactsImportError('abandoned')).resolves.toBe(contactsImportErrorFallback('abandoned'))
    expect(reportErrorMock).toHaveBeenCalledWith(failure, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_import_translate_failed',
    })
  })

  it('uses the unknown fallback for an unmapped code', () => {
    expect(contactsImportErrorFallback('nope')).toBe(contactsImportErrorFallback('unknown'))
  })
})
