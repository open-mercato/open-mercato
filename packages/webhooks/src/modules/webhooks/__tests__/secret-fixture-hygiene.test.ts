/** @jest-environment node */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateWebhookSecret } from '@open-mercato/shared/lib/webhooks'

const WEBHOOKS_SRC_ROOT = join(__dirname, '..', '..', '..')
const STRIPE_WHSEC_LITERAL_PATTERN = new RegExp(
  `${['wh', 'sec_'].join('')}[A-Za-z0-9]{20,}`,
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

describe('webhooks secret fixture hygiene', () => {
  it('contains no static Stripe-pattern webhook signing secret literals in packages/webhooks/src', () => {
    const files = collectSourceFiles(WEBHOOKS_SRC_ROOT)
    expect(files.length).toBeGreaterThan(0)

    const violations: Array<{ file: string; match: string }> = []
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8')
      const matches = content.match(STRIPE_WHSEC_LITERAL_PATTERN)
      if (matches) {
        for (const match of matches) {
          violations.push({
            file: filePath.slice(WEBHOOKS_SRC_ROOT.length + 1),
            match: `${match.slice(0, 10)}...`,
          })
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('runtime generateWebhookSecret still issues valid prefixed signing secrets', () => {
    const generated = generateWebhookSecret()
    expect(generated.startsWith(['wh', 'sec_'].join(''))).toBe(true)
    expect(generated.length).toBeGreaterThan(24)
  })
})
