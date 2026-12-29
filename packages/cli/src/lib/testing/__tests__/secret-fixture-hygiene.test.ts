/** @jest-environment node */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET,
  buildResendStubEnvironment,
} from '../integration'

const CLI_TESTING_SRC_ROOT = join(__dirname, '..')
const STRIPE_WHSEC_PREFIX = ['wh', 'sec_'].join('')
const STRIPE_WHSEC_LITERAL_PATTERN = new RegExp(
  `${STRIPE_WHSEC_PREFIX}[A-Za-z0-9+/=_-]{20,}`,
  'g',
)

function collectSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath))
    } else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)) {
      results.push(fullPath)
    }
  }
  return results
}

describe('cli testing secret fixture hygiene', () => {
  it('contains no static Stripe-pattern webhook signing secret literals in packages/cli/src/lib/testing', () => {
    const files = collectSourceFiles(CLI_TESTING_SRC_ROOT)
    expect(files.length).toBeGreaterThan(0)

    const violations: Array<{ file: string; match: string }> = []
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8')
      const matches = content.match(STRIPE_WHSEC_LITERAL_PATTERN)
      if (matches) {
        for (const match of matches) {
          violations.push({
            file: relative(CLI_TESTING_SRC_ROOT, filePath).split('\\').join('/'),
            match: `${match.slice(0, 6)}... (len=${match.length})`,
          })
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('constructs RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET at runtime with the expected Resend stub value', () => {
    const expectedSeed = 'open-mercato-integration-resend-webhook-secret'
    expect(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET.startsWith(STRIPE_WHSEC_PREFIX)).toBe(true)
    expect(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET.length).toBeGreaterThan(24)

    const encodedPayload = RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET.slice(STRIPE_WHSEC_PREFIX.length)
    expect(Buffer.from(encodedPayload, 'base64').toString('utf8')).toBe(expectedSeed)
    expect(buildResendStubEnvironment('http://127.0.0.1:5001').RESEND_WEBHOOK_SIGNING_SECRET).toBe(
      RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET,
    )
  })

  it('hygiene pattern matches both base64 and alphanumeric Stripe-pattern webhook secrets', () => {
    expect(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET.match(STRIPE_WHSEC_LITERAL_PATTERN)).toEqual([
      RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET,
    ])
    const syntheticAlnum = `${STRIPE_WHSEC_PREFIX}${'a1B2c3D4'.repeat(4)}`
    expect(syntheticAlnum.match(STRIPE_WHSEC_LITERAL_PATTERN)).toEqual([syntheticAlnum])
  })
})
