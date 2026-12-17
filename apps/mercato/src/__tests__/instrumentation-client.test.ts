import fs from 'node:fs'
import path from 'node:path'

describe('instrumentation-client', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('keeps zod off the eval probe that a strict production CSP reports as a violation', async () => {
    const functionSpy = jest.spyOn(globalThis, 'Function')
    await import('../instrumentation-client')
    const { z } = await import('zod')

    const schema = z.object({ id: z.string(), count: z.number() })
    expect(schema.parse({ id: 'a', count: 1 })).toEqual({ id: 'a', count: 1 })

    expect(z.config().jitless).toBe(true)
    expect(functionSpy).not.toHaveBeenCalled()
  })

  it('keeps the standalone template in sync', () => {
    const appSource = fs.readFileSync(path.resolve(__dirname, '../instrumentation-client.ts'), 'utf8')
    const templateSource = fs.readFileSync(
      path.resolve(__dirname, '../../../../packages/create-app/template/src/instrumentation-client.ts'),
      'utf8',
    )
    expect(templateSource).toBe(appSource)
  })
})
