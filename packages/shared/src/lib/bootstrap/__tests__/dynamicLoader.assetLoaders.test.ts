/**
 * @jest-environment node
 *
 * Next.js bundles image, font and stylesheet imports in module components, so an app module's
 * component may `import icon from './icon.svg'`. The CLI/worker/scheduler bundles reach the same
 * files and used to fail with `No loader is configured for ".svg" files`, dropping the generated
 * registry or aborting every command; a `.css` import wrote a stray stylesheet next to the
 * compiled registry (#12430).
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { CLI_BUNDLE_LOADERS, compileAppSourceFile } from '../dynamicLoader'

const ASSET_FILES: Record<string, string> = {
  'status-icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
  'status-icon.png': 'not really a png',
  'photo.jpg': 'not really a jpeg',
  'font.woff2': 'not really a font',
  'status.css': '.status { color: red; }\n',
  'status.module.scss': '.status { .badge { color: red; } }\n',
}

describe('CLI bundle asset loaders', () => {
  let appRoot: string

  beforeEach(() => {
    appRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'om-asset-loaders-')))
    fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }))
    fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022' } }))
    const libDir = path.join(appRoot, 'src', 'modules', 'probe', 'lib')
    fs.mkdirSync(libDir, { recursive: true })
    for (const [name, content] of Object.entries(ASSET_FILES)) {
      fs.writeFileSync(path.join(libDir, name), content)
    }
    fs.writeFileSync(path.join(libDir, 'status.ts'), [
      "import statusIcon from './status-icon.svg'",
      "import statusPng from './status-icon.png'",
      "import photo from './photo.jpg'",
      "import font from './font.woff2'",
      "import styles from './status.module.scss'",
      "import './status.css'",
      "export const STATUSES = ['new', 'in_progress', 'done']",
      'export const assets = [statusIcon, statusPng, photo, font, styles]',
      '',
    ].join('\n'))
  })

  afterEach(() => {
    fs.rmSync(appRoot, { recursive: true, force: true })
  })

  it('maps every common asset extension to an empty module and keeps JSON imports', () => {
    expect(CLI_BUNDLE_LOADERS['.json']).toBe('json')
    for (const extension of ['.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.css', '.scss']) {
      expect(CLI_BUNDLE_LOADERS[extension]).toBe('empty')
    }
  })

  it('bundles app sources that import images, fonts and stylesheets without writing stray assets', async () => {
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    fs.mkdirSync(generatedDir, { recursive: true })
    const entry = path.join(generatedDir, 'modules.cli.generated.ts')
    fs.writeFileSync(entry, [
      "import { STATUSES, assets } from '../../src/modules/probe/lib/status'",
      'console.log(JSON.stringify({ statuses: STATUSES, assetCount: assets.length }))',
      '',
    ].join('\n'))
    const outFile = path.join(generatedDir, 'modules.cli.generated.mjs')

    await compileAppSourceFile(entry, { appRoot, outFile, silent: true })

    const strayOutputs = fs.readdirSync(generatedDir).filter((name) => !/\.(ts|mjs|json)$/.test(name))
    expect(strayOutputs).toEqual([])

    const result = spawnSync(process.execPath, [outFile], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ statuses: ['new', 'in_progress', 'done'], assetCount: 5 })
  })
})
