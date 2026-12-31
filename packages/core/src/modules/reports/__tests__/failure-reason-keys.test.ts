import fs from 'node:fs'
import path from 'node:path'

const moduleDir = path.resolve(__dirname, '..')
const locales = ['en', 'pl', 'de', 'es', 'ko'] as const
const dictionaries = Object.fromEntries(
  locales.map((locale) => [locale, JSON.parse(fs.readFileSync(path.join(moduleDir, 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>]),
)

// Codes the failure handlers derive themselves, plus every AggregateUserError code they pass through.
const derivedCodes = ['field_acl_denied', 'execution_failed']
const aggregateCodes = Array.from(
  fs.readFileSync(path.join(moduleDir, 'lib', 'sql', 'errors.ts'), 'utf8').matchAll(/readonly code = '([a-z_]+)'/g),
  (match) => match[1],
)

function thrownCodes(file: string, errorClasses: string[]): string[] {
  const source = fs.readFileSync(path.join(moduleDir, 'workers', file), 'utf8')
  const pattern = new RegExp(`new (?:${errorClasses.join('|')})\\('([a-z_]+)'\\)`, 'g')
  return Array.from(source.matchAll(pattern), (match) => match[1])
}

describe('failure notification reasons are translated', () => {
  const cases = [
    { notification: 'schedule_failed', codes: thrownCodes('reports-schedule-execute.ts', ['ScheduleRunError', 'DisableScheduleError']) },
    { notification: 'snapshot_failed', codes: thrownCodes('reports-snapshot-capture.ts', ['SnapshotCaptureError']) },
  ]

  it('finds the codes the workers throw', () => {
    for (const { codes } of cases) expect(codes.length).toBeGreaterThan(2)
    expect(aggregateCodes).toEqual(expect.arrayContaining(['dataset_not_aggregatable', 'report_timeout']))
  })

  it.each(cases)('$notification has a reason for every code in every locale', ({ notification, codes }) => {
    const all = Array.from(new Set([...codes, ...derivedCodes, ...aggregateCodes]))
    const missing = locales.flatMap((locale) =>
      all
        .map((code) => `reports.notifications.${notification}.reasons.${code}`)
        .filter((key) => !dictionaries[locale][key])
        .map((key) => `${locale}:${key}`),
    )
    expect(missing).toEqual([])
  })
})

describe('export failure reasons are translated', () => {
  // ExportJobError codes the export job throws, plus the dashboard identity codes it passes through.
  const thrown = Array.from(
    fs.readFileSync(path.join(moduleDir, 'lib', 'export-job.ts'), 'utf8').matchAll(/new ExportJobError\('([a-z_]+)'\)/g),
    (match) => match[1],
  )
  const identityCodes = Array.from(
    fs.readFileSync(path.join(moduleDir, 'lib', 'dashboard-request.ts'), 'utf8').match(/DashboardIdentityErrorCode = ([^\n]+)/)?.[1].matchAll(/'([a-z_]+)'/g) ?? [],
    (match) => match[1],
  )

  it('finds the codes the export job throws', () => {
    expect(thrown).toEqual(expect.arrayContaining(['dashboard_not_found', 'report_access_denied']))
    expect(identityCodes).toEqual(['run_as_user_missing', 'view_as_forbidden', 'run_as_user_invalid'])
  })

  it('has a reason for every code in every locale', () => {
    const missing = locales.flatMap((locale) =>
      Array.from(new Set([...thrown, ...identityCodes]))
        .map((code) => `reports.exports.failureReasons.${code}`)
        .filter((key) => !dictionaries[locale][key])
        .map((key) => `${locale}:${key}`),
    )
    expect(missing).toEqual([])
  })
})
