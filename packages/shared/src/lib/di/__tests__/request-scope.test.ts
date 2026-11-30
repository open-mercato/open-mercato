import { runInOwnedRequestScope, runWithRequestScopeAcquisition, trackRequestScopeDisposal } from '../request-scope'

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('owned request scope', () => {
  it('disposes a nested Awilix scope before its parent', async () => {
    const { asFunction, createContainer } = await import('awilix')
    const disposed: string[] = []
    const parent = createContainer().register({
      resource: asFunction(() => ({})).scoped().disposer(() => { disposed.push('parent') }),
    })
    await runInOwnedRequestScope(async () => {
      trackRequestScopeDisposal(parent)
      parent.resolve('resource')
      const child = parent.createScope().register({
        resource: asFunction(() => ({})).scoped().disposer(() => { disposed.push('child') }),
      })
      child.resolve('resource')
    })
    expect(disposed).toEqual(['child', 'parent'])
  })

  it('waits for an in-flight acquisition to finish initialization before cleanup', async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const dispose = jest.fn(async () => {})
    let initialized = false
    const boundary = runInOwnedRequestScope(() => {
      void runWithRequestScopeAcquisition(async () => {
        const scope = { dispose }
        trackRequestScopeDisposal(scope)
        await blocked
        expect(dispose).not.toHaveBeenCalled()
        initialized = true
        return scope
      })
      return 'result'
    })
    await tick()
    expect(dispose).not.toHaveBeenCalled()
    release()
    expect(await boundary).toBe('result')
    expect(initialized).toBe(true)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('preserves handler outcomes when cleanup fails', async () => {
    const setup = () => trackRequestScopeDisposal({ dispose: async () => { throw new Error('[internal] cleanup failed') } })
    expect(await runInOwnedRequestScope(() => { setup(); return 'success' })).toBe('success')
    const failure = new Error('[internal] handler failed')
    await expect(runInOwnedRequestScope(() => { setup(); throw failure })).rejects.toBe(failure)
  })
})

it('awaits the same cleanup when stream cancellation races with a pending read', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const dispose = jest.fn(async () => blocked)
  const response = await runInOwnedRequestScope(() => {
    trackRequestScopeDisposal({ dispose })
    return new Response(new ReadableStream<Uint8Array>({}, { highWaterMark: 0 }))
  })
  const reader = response.body!.getReader()
  const reading = reader.read()
  let completed = false
  const cancelling = reader.cancel().then(() => { completed = true })
  await tick()
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(completed).toBe(false)
  release()
  await Promise.all([reading, cancelling])
  expect(completed).toBe(true)
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('keeps scopes alive until asynchronous source cancellation finishes despite pending read EOF', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const dispose = jest.fn(async () => {})
  const cancelled = jest.fn(async () => {
    await blocked
    expect(dispose).not.toHaveBeenCalled()
  })
  const response = await runInOwnedRequestScope(() => {
    trackRequestScopeDisposal({ dispose })
    return new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }, { highWaterMark: 0 }))
  })
  const reader = response.body!.getReader()
  const reading = reader.read()
  await tick()
  const cancelling = reader.cancel()
  await tick()
  expect(cancelled).toHaveBeenCalledTimes(1)
  expect(dispose).not.toHaveBeenCalled()
  release()
  await Promise.all([reading, cancelling])
  expect(dispose).toHaveBeenCalledTimes(1)
})
