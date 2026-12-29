import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const moduleRoot = path.resolve(__dirname, '..')
const skippedDirectories = new Set(['__tests__', '__integration__', 'migrations', 'node_modules', 'i18n'])

const principalEntities = new Set(['UserMfaMethod', 'MfaRecoveryCode', 'MfaChallenge', 'MfaVerificationState'])
const audienceEntities = new Set(['MfaEnforcementPolicy'])
const principalTables = ['user_mfa_methods', 'mfa_recovery_codes', 'mfa_challenges', 'mfa_verification_states']

const ormCallPattern = /\.(find|findOne|count|nativeUpdate|nativeDelete|create)\s*(?:<[^>(]*>)?\(\s*([A-Za-z_$][\w$]*)\s*,/g
const decryptionCallPattern = /\b(findWithDecryption|findOneWithDecryption)\s*(?:<[^>(]*>)?\(\s*[\w$.]+\s*,\s*([A-Za-z_$][\w$]*)\s*,/g
const stringLiteralPattern = /'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g

type Allowance = { file: string; snippet: string; justification: string }

const allowlist: Allowance[] = []

type Violation = { file: string; line: number; detail: string }

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (skippedDirectories.has(entry)) continue
    const fullPath = path.join(dir, entry)
    if (statSync(fullPath).isDirectory()) {
      collectSourceFiles(fullPath, out)
    } else if (/\.tsx?$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) {
      out.push(fullPath)
    }
  }
}

function readBalancedObject(source: string, startIndex: number): string | null {
  let cursor = startIndex
  while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1
  if (source[cursor] !== '{') return null
  let depth = 0
  for (let index = cursor; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(cursor, index + 1)
    }
  }
  return null
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

function isAllowed(file: string, text: string): boolean {
  return allowlist.some((entry) => file.endsWith(entry.file) && text.includes(entry.snippet))
}

function inspectFile(file: string): { calls: number; violations: Violation[] } {
  const source = readFileSync(file, 'utf8')
  const relative = path.relative(moduleRoot, file)
  const violations: Violation[] = []
  let calls = 0

  const inspectCall = (entity: string, argumentStart: number, matchIndex: number, method: string) => {
    const needsPrincipal = principalEntities.has(entity)
    const needsAudience = audienceEntities.has(entity)
    if (!needsPrincipal && !needsAudience) return
    calls += 1
    const literal = readBalancedObject(source, argumentStart)
    const line = lineOf(source, matchIndex)
    if (!literal) {
      if (!isAllowed(relative, source.slice(matchIndex, matchIndex + 200))) {
        violations.push({ file: relative, line, detail: `${method}(${entity}, …) does not pass an inspectable object literal` })
      }
      return
    }
    const satisfied = needsPrincipal
      ? literal.includes('principalType') || literal.includes('principalFilter(')
      : literal.includes('audience')
    if (!satisfied && !isAllowed(relative, literal)) {
      violations.push({
        file: relative,
        line,
        detail: `${method}(${entity}, …) is missing ${needsPrincipal ? 'a principal filter' : 'an audience filter'}`,
      })
    }
  }

  for (const match of source.matchAll(ormCallPattern)) {
    inspectCall(match[2], (match.index ?? 0) + match[0].length, match.index ?? 0, match[1])
  }
  for (const match of source.matchAll(decryptionCallPattern)) {
    inspectCall(match[2], (match.index ?? 0) + match[0].length, match.index ?? 0, match[1])
  }

  for (const match of source.matchAll(stringLiteralPattern)) {
    const text = match[0]
    const touchesPrincipalTable = principalTables.some((table) => new RegExp(`\\b${table}\\b`).test(text))
    if (!touchesPrincipalTable) continue
    if (!/\b(select|update|delete|insert)\b/i.test(text)) continue
    calls += 1
    if (/\buser_id\b/.test(text) && !/\bprincipal_type\b/.test(text) && !isAllowed(relative, text)) {
      violations.push({
        file: relative,
        line: lineOf(source, match.index ?? 0),
        detail: 'raw SQL keyed by user_id does not constrain principal_type',
      })
    }
    if (/^\s*['`]\s*update\s+mfa_challenges\b/i.test(text) && !/\bprincipal_type\b/.test(text) && !isAllowed(relative, text)) {
      violations.push({
        file: relative,
        line: lineOf(source, match.index ?? 0),
        detail: 'raw UPDATE on mfa_challenges does not constrain principal_type',
      })
    }
  }

  return { calls, violations }
}

describe('MFA principal / audience filter coverage', () => {
  const files: string[] = []
  collectSourceFiles(moduleRoot, files)
  const results = files.map((file) => inspectFile(file))

  it('scans the services and commands that query MFA tables', () => {
    const scannedServices = files.filter((file) => file.includes(`${path.sep}services${path.sep}`))
    const scannedCommands = files.filter((file) => file.includes(`${path.sep}commands${path.sep}`))
    expect(scannedServices.length).toBeGreaterThanOrEqual(5)
    expect(scannedCommands.length).toBeGreaterThanOrEqual(5)
    const totalCalls = results.reduce((sum, result) => sum + result.calls, 0)
    expect(totalCalls).toBeGreaterThan(40)
  })

  it('every query on principal-owned MFA tables filters by principal, and every policy query by audience', () => {
    const violations = results.flatMap((result) => result.violations)
    expect(violations).toEqual([])
  })

  it('keeps every allowlist entry justified and still matching code', () => {
    for (const entry of allowlist) {
      expect(entry.justification.trim().length).toBeGreaterThan(20)
      const matchingFile = files.find((file) => file.endsWith(entry.file))
      expect(matchingFile).toBeDefined()
      expect(readFileSync(matchingFile as string, 'utf8')).toContain(entry.snippet)
    }
  })

  it('detects an unfiltered query in a synthetic source', () => {
    const synthetic = "await em.find(UserMfaMethod, { userId, isActive: true })"
    const matches = Array.from(synthetic.matchAll(ormCallPattern))
    expect(matches).toHaveLength(1)
    const literal = readBalancedObject(synthetic, (matches[0].index ?? 0) + matches[0][0].length)
    expect(literal).toBe('{ userId, isActive: true }')
    expect(literal?.includes('principalType')).toBe(false)
  })
})
