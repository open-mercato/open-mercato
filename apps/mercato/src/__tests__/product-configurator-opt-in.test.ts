import fs from 'node:fs'
import path from 'node:path'

const FLAG = 'OM_ENABLE_PRODUCT_CONFIGURATOR'
const MODULE_ID = 'product_configurator'
const TEMPLATE_MODULES = path.resolve(__dirname, '..', '..', '..', '..', 'packages', 'create-app', 'template', 'src', 'modules.ts')

type ModuleEntry = { id: string; from?: string }

function loadEnabledModules(flag: string | undefined): ModuleEntry[] {
  const saved = process.env[FLAG]
  if (flag === undefined) delete process.env[FLAG]
  else process.env[FLAG] = flag
  try {
    let entries: ModuleEntry[] = []
    jest.isolateModules(() => {
      entries = (require('../modules') as { enabledModules: ModuleEntry[] }).enabledModules
    })
    return entries
  } finally {
    if (saved === undefined) delete process.env[FLAG]
    else process.env[FLAG] = saved
  }
}

describe('product configurator is opt-in', () => {
  it('is not registered when the flag is unset', () => {
    expect(loadEnabledModules(undefined).map((entry) => entry.id)).not.toContain(MODULE_ID)
  })

  it('is registered from its package when the flag is true', () => {
    const entry = loadEnabledModules('true').find((candidate) => candidate.id === MODULE_ID)
    expect(entry).toEqual({ id: MODULE_ID, from: '@open-mercato/product-configurator' })
  })

  it('is registered only inside the flag check in the create-app template', () => {
    const source = fs.readFileSync(TEMPLATE_MODULES, 'utf8')
    const registrations = source.match(/id:\s*'product_configurator'/g) ?? []
    expect(registrations).toHaveLength(1)
    expect(source).toMatch(
      /if \(parseBooleanWithDefault\(process\.env\.OM_ENABLE_PRODUCT_CONFIGURATOR, false\)\) \{\s*enabledModules\.push\(\{ id: 'product_configurator', from: '@open-mercato\/product-configurator' \}\)\s*\}/,
    )
  })
})
