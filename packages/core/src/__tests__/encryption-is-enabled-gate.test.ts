import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import * as ts from 'typescript'

const repoRoot = resolve(__dirname, '../../../..')

const READ_SIDE = 'read side: no key means the value stays sealed, nothing is written (Step 13 moves it to the cache-only lookup)'
const OPS_CLI = 'ops CLI aborts when the key provider is unhealthy instead of writing'

const isEnabledAllowlist = new Map<string, string>([
  ['packages/core/src/modules/auth/cli.ts', OPS_CLI],
  ['packages/core/src/modules/entities/cli.ts', OPS_CLI],
  ['packages/core/src/modules/entities/lib/rotate-custom-entity-documents.ts', OPS_CLI],
  ['packages/shared/src/lib/query/encrypted-sort.ts', READ_SIDE],
  ['packages/shared/src/lib/query/ciphertext-search-warning.ts', READ_SIDE],
  ['packages/core/src/modules/query_index/lib/search-tokens.ts', READ_SIDE],
  ['packages/core/src/modules/query_index/lib/engine.ts', READ_SIDE],
  ['packages/shared/src/lib/encryption/customFieldValues.ts', READ_SIDE],
  ['packages/shared/src/lib/encryption/indexDoc.ts', READ_SIDE],
  ['packages/shared/src/lib/encryption/subscriber.ts', READ_SIDE],
  ['packages/shared/src/lib/encryption/tenantDataEncryptionService.ts', 'encrypted-field listing for readers; writes decide through requireWriteDek/resolveWriteDecision'],
  ['packages/core/src/modules/audit_logs/services/actionLogService.ts', READ_SIDE],
  ['packages/core/src/modules/auth/lib/userEmail.ts', READ_SIDE],
  ['packages/core/src/modules/dashboards/services/widgetDataService.ts', READ_SIDE],
  ['packages/enterprise/src/modules/agent_orchestrator/lib/webSearch/secretStorage.ts', READ_SIDE],
  ['packages/search/src/strategies/vector.strategy.ts', READ_SIDE],
  ['packages/search/src/lib/presenter-enricher.ts', READ_SIDE],
  ['packages/search/src/vector/lib/result-decryption.ts', READ_SIDE],
])

const encryptionReceiver = /(?:^|\.)(?:\w*encrypt\w*|service|this)$/i

function receiverText(node: ts.Expression, source: ts.SourceFile): string {
  return node.getText(source).replace(/\?\./g, '.').replace(/\s+/g, '')
}

function isEnabledCallee(node: ts.Expression): ts.Expression | null {
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'isEnabled') return node.expression
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'isEnabled') {
    return node.expression
  }
  return null
}

function findEncryptionIsEnabledCalls(fileName: string, text: string): number[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lines: number[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const receiver = isEnabledCallee(node.expression)
      if (receiver && encryptionReceiver.test(receiverText(receiver, source))) {
        lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return lines
}

function listProductionFiles(): string[] {
  return globSync(['{apps,packages}/**/src/**/*.{ts,tsx}'], {
    cwd: repoRoot,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/__tests__/**',
      '**/__integration__/**',
      '**/__fixtures__/**',
      '**/__benchmarks__/**',
      '**/testing/**',
      '**/*.test.*',
      '**/*.spec.*',
    ],
  }).map((file) => file.split(sep).join('/'))
}

describe('isEnabled() is never the only gate of an encrypt path', () => {
  it.each([
    'if (!service.isEnabled()) return payload',
    'if (encryptionService?.isEnabled()) seal()',
    'if (service.isEnabled?.() === false) return doc',
    'if (!this.tenantEncryptionService?.isEnabled()) return entry',
    'if (!options.encryptionService.isEnabled()) abort()',
    'if (!this.isEnabled()) return []',
    "if (encryption['isEnabled']()) seal()",
  ])('flags %s', (source) => {
    expect(findEncryptionIsEnabledCalls('fixture.ts', source)).toHaveLength(1)
  })

  it.each([
    'await loadMore.isEnabled()',
    'getUpgradeActionsCompatibility()?.isEnabled()',
    'featureToggle.isEnabled()',
    'typeof service.isEnabled === "function"',
    'isEnabled(): boolean { return true }',
  ])('does not flag %s', (source) => {
    expect(findEncryptionIsEnabledCalls('fixture.ts', source)).toEqual([])
  })

  it('finds no isEnabled() gate outside the classified allowlist', () => {
    const files = listProductionFiles()
    expect(files).toContain('packages/shared/src/lib/encryption/tenantDataEncryptionService.ts')
    const violations: string[] = []
    for (const file of files) {
      const text = readFileSync(join(repoRoot, file), 'utf8')
      if (!text.includes('isEnabled')) continue
      if (isEnabledAllowlist.has(file)) continue
      for (const line of findEncryptionIsEnabledCalls(file, text)) violations.push(`${file}:${line}`)
    }
    expect(violations).toEqual([])
  })

  it('lists only files that still call isEnabled() on an encryption service', () => {
    const stale = [...isEnabledAllowlist.keys()].filter((file) => {
      const text = readFileSync(join(repoRoot, file), 'utf8')
      return findEncryptionIsEnabledCalls(file, text).length === 0
    })
    expect(stale).toEqual([])
  })
})
