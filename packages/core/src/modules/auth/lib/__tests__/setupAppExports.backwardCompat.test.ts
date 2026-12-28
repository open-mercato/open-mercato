/** @jest-environment node */
import * as path from 'node:path'
import * as ts from 'typescript'

const FIXTURE = path.join(__dirname, '__fixtures__', 'legacySetupAppConsumers.ts')
const TSCONFIG = path.join(__dirname, '..', '..', '..', '..', '..', 'tsconfig.json')

function fixtureDiagnostics(): string[] {
  const config = ts.readConfigFile(TSCONFIG, ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(TSCONFIG))
  const program = ts.createProgram([FIXTURE], { ...parsed.options, noEmit: true })
  const source = program.getSourceFile(FIXTURE)
  if (!source) throw new Error('[internal] fixture not found')
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map((diagnostic) =>
    ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  )
}

describe('auth setup-app role ACL exports stay backward compatible', () => {
  it('keeps ensureDefaultRoleAcls, ensureCustomRoleAcls and ensureRoleAclFor assignable to () => Promise<void>', () => {
    expect(fixtureDiagnostics()).toEqual([])
  }, 180000)
})
