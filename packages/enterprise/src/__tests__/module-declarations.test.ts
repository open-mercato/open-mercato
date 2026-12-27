import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const packages = resolve(__dirname, '../../..')
const modules = readdirSync(packages)
  .filter((name) => name === 'enterprise' || name.startsWith('enterprise-'))
  .map((name) => join(packages, name, 'src/modules'))
  .filter((root) => existsSync(root))
  .flatMap((root) => readdirSync(root).map((name) => join(root, name)))
  .filter((directory) => existsSync(join(directory, 'index.ts')))

describe('Enterprise module discovery', () => {
  it.each(modules)('loads both declarations for %s', (directory) => {
    for (const [file, name] of [['privacy', 'privacy'], ['data-exit', 'dataExit']]) {
      const declaration = require(join(directory, file))
      expect(declaration[name]).toBeDefined()
      expect(declaration.default).toBe(declaration[name])
    }
  })
})
