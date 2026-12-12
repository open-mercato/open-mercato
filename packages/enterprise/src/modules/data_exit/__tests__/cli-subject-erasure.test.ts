import cli from '../cli'
import {
  parseIdentifierPair,
  parseSubjectEraseArgs,
  parseSubjectExportArgs,
  parseSubjectPair,
} from '../lib/cliArgs'

describe('data_exit subject-erase and subject-export CLI parsing', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000010'
  const runId = '00000000-0000-4000-8000-000000000201'
  const personId = '00000000-0000-4000-8000-000000000101'

  it('registers subject-erase and subject-export commands in cli export', () => {
    const names = cli.map((c) => c.command)
    expect(names).toContain('subject-erase')
    expect(names).toContain('subject-export')
  })

  it('parses multi-colon subject pairs and identifier pairs cleanly', () => {
    expect(parseSubjectPair(`customers:person:${personId}`)).toEqual({
      kind: 'customers:person',
      id: personId,
    })
    expect(parseIdentifierPair('email:jane+tag@example.com')).toEqual({
      kind: 'email',
      value: 'jane+tag@example.com',
    })
    expect(() => parseSubjectPair('invalid')).toThrow()
    expect(() => parseIdentifierPair('invalid')).toThrow()
  })

  it('parses preview, apply, batch, approval, retry, and certificate invocations', () => {
    const preview = parseSubjectEraseArgs([
      '--tenant',
      tenantId,
      '--organization',
      orgId,
      '--mode',
      'hard_delete',
      '--policy',
      'fallback_anonymize',
      '--subject',
      `customers:person:${personId}`,
    ])
    expect(preview.apply).toBe(false)
    expect(preview.mode).toBe('hard_delete')
    expect(preview.policy).toBe('fallback_anonymize')
    expect(preview.subjects).toEqual([{ kind: 'customers:person', id: personId }])

    // --apply without --plan-hash / --confirm fails validation
    expect(() =>
      parseSubjectEraseArgs([
        '--tenant',
        tenantId,
        '--mode',
        'anonymize',
        '--subject',
        `customers:person:${personId}`,
        '--apply',
      ]),
    ).toThrow('data_exit.erasure.cli.missingApplyConfirmation')

    // --approve requires --plan-hash and --confirm
    const approve = parseSubjectEraseArgs([
      '--tenant',
      tenantId,
      '--approve',
      runId,
      '--plan-hash',
      'v1.token.sig',
      '--confirm',
      'ANONYMIZE 1 SUBJECT',
    ])
    expect(approve.approveRunId).toBe(runId)
    expect(approve.planHash).toBe('v1.token.sig')

    // --certificate
    const cert = parseSubjectEraseArgs(['--tenant', tenantId, '--certificate', runId, '--out', 'cert.json'])
    expect(cert.certificateRunId).toBe(runId)
    expect(cert.out).toBe('cert.json')

    // --subjects-file cannot be mixed with --subject
    expect(() =>
      parseSubjectEraseArgs([
        '--tenant',
        tenantId,
        '--mode',
        'anonymize',
        '--subjects-file',
        'list.txt',
        '--subject',
        `customers:person:${personId}`,
      ]),
    ).toThrow('data_exit.erasure.cli.mixedTargetSources')
  })

  it('parses subject-export args', () => {
    const exp = parseSubjectExportArgs([
      '--tenant',
      tenantId,
      '--subject',
      `customers:person:${personId}`,
      '--no-files',
    ])
    expect(exp.subjects).toEqual([{ kind: 'customers:person', id: personId }])
    expect(exp.includeFiles).toBe(false)
  })
})
