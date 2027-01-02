import { describeBootstrapError, isMissingGeneratedFilesError } from '../missing-generated-files'

const GENERATED_IMPORTER = '/app/.mercato/generated/modules.cli.generated.mjs'

describe('isMissingGeneratedFilesError', () => {
  it('recognizes a missing generated ESM file', () => {
    const error = new Error(`Cannot find module '/app/.mercato/generated/entities.ids.generated.mjs' imported from ${GENERATED_IMPORTER}`)
    expect(isMissingGeneratedFilesError(error)).toBe(true)
  })

  it('recognizes a missing generated CommonJS require with a Windows path', () => {
    const error = new Error("Cannot find module 'C:\\app\\.mercato\\generated\\di.generated.js'\nRequire stack:\n- C:\\app\\bin.js")
    expect(isMissingGeneratedFilesError(error)).toBe(true)
  })

  it('recognizes a missing dev supervisor manifest', () => {
    const error = new Error('ENOENT: no such file or directory, open \'/app/.mercato/generated/dev-supervisor.generated.json\'')
    expect(isMissingGeneratedFilesError(error)).toBe(true)
  })

  it('ignores an unrelated missing module imported from a generated file (#8109)', () => {
    const error = new Error(`Cannot find module '/app/node_modules/next/server' imported from ${GENERATED_IMPORTER}`)
    expect(isMissingGeneratedFilesError(error)).toBe(false)
  })

  it('ignores an unrelated missing CommonJS module whose require stack contains generated paths', () => {
    const error = new Error(`Cannot find module 'next/server'\nRequire stack:\n- ${GENERATED_IMPORTER}`)
    expect(isMissingGeneratedFilesError(error)).toBe(false)
  })

  it('ignores errors that are not module resolution failures', () => {
    expect(isMissingGeneratedFilesError(new Error('Connection refused at /app/.mercato/cache'))).toBe(false)
    expect(isMissingGeneratedFilesError('boom')).toBe(false)
  })
})

describe('describeBootstrapError', () => {
  it('returns the first line of the original error message', () => {
    const error = new Error("Cannot find module '/app/.mercato/generated/di.generated.js'\nRequire stack:\n- /app/bin.js")
    expect(describeBootstrapError(error)).toBe("Cannot find module '/app/.mercato/generated/di.generated.js'")
  })
})
