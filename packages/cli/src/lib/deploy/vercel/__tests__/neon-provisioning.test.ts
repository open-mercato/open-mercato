import { pullProvisionedPreview } from '../neon-provisioning'

const pooled = 'postgresql://test:secret@ep-preview-test-pooler.us.neon.tech/app?sslmode=require'
const direct = pooled.replace('-pooler.', '.')

it('waits for new Neon bindings to arrive separately and retains the complete environment', async () => {
  const complete = { DATABASE_URL: pooled, POSTGRES_URL_NON_POOLING: direct, OTHER: 'setting' }
  const pull = jest.fn<Promise<NodeJS.ProcessEnv>, [AbortSignal]>()
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ DATABASE_URL: pooled }).mockResolvedValue(complete)
  const wait = jest.fn(async (_ms: number) => {})
  await expect(pullProvisionedPreview(pull, wait)).resolves.toEqual(complete)
  expect(wait.mock.calls).toEqual([[1000], [2000]])
  expect(new Set(pull.mock.calls.map(([signal]) => signal)).size).toBe(1)
})

it.each([{ DATABASE_URL: '[SENSITIVE]' }, { DATABASE_URL_UNPOOLED: '' }, { POSTGRES_URL_NON_POOLING: 'redis://another:private@cache' }])(
  'rejects an invalid present binding immediately', async env => {
    const wait = jest.fn()
    await expect(pullProvisionedPreview(async () => env, wait)).rejects.toThrow('valid TLS PostgreSQL URLs')
    expect(wait).not.toHaveBeenCalled()
  },
)

it('stops polling when Vercel never supplies the direct URL', async () => {
  const pull = jest.fn(async () => ({ DATABASE_URL: pooled }))
  const wait = jest.fn()
  await expect(pullProvisionedPreview(pull, wait)).rejects.toThrow('after the integration finishes connecting')
  expect(pull).toHaveBeenCalledTimes(7)
  expect(wait).toHaveBeenCalledTimes(6)
})
