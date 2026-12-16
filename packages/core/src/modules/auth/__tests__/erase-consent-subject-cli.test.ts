import { parseEraseConsentSubjectArgs, runEraseConsentSubjectCommand } from '../cli'
import type { ConsentLogService } from '../lib/consentLogService'

describe('mercato auth erase-consent-subject CLI', () => {
  const userId = '11111111-1111-4111-8111-111111111111'
  const tenantId = '22222222-2222-4222-8222-222222222222'

  function createService(found: boolean): jest.Mocked<ConsentLogService> {
    return {
      record: jest.fn(),
      resolveSubjectRef: jest.fn(),
      eraseConsentSubject: jest.fn(async () => ({
        found,
        eventsAnonymized: found ? 2 : 0,
        projectionsDeleted: found ? 1 : 0,
        subjectDeleted: found,
      })),
    }
  }

  it('refuses without confirmation when --yes is omitted in non-interactive shells', async () => {
    const service = createService(true)
    const args = parseEraseConsentSubjectArgs(['--user-id', userId, '--tenant-id', tenantId])
    await expect(runEraseConsentSubjectCommand(args, { consentLogService: service })).rejects.toThrow(/Pass --yes/i)
    expect(service.eraseConsentSubject).not.toHaveBeenCalled()
  })

  it('throws non-zero without writing when subject is unknown', async () => {
    const service = createService(false)
    const args = parseEraseConsentSubjectArgs(['--user-id', userId, '--tenant-id', tenantId, '--yes'])
    await expect(runEraseConsentSubjectCommand(args, { consentLogService: service, log: () => {} })).rejects.toThrow(
      /Consent subject not found/i,
    )
    expect(service.eraseConsentSubject).toHaveBeenCalledWith({ userId, tenantId })
  })

  it('erases subject when confirmed with --yes', async () => {
    const service = createService(true)
    const logs: string[] = []
    const args = parseEraseConsentSubjectArgs(['--user-id', userId, '--tenant-id', tenantId, '--yes'])
    const res = await runEraseConsentSubjectCommand(args, {
      consentLogService: service,
      log: (m) => logs.push(m),
    })
    expect(res).toEqual({ eventsAnonymized: 2, projectionsDeleted: 1, subjectDeleted: true })
    expect(logs[0]).toContain('eventsAnonymized=2')
  })
})
