import { withSessionRevocationCommand } from '../revoke-all-sessions'

const mockCreateRequestContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

const tenantId = 'c34deaea-0b59-4f72-9ac7-d2d7f20132ed'
const mockDeleteStaff = jest.fn()
const mockRevokeCustomer = jest.fn()
const mockDispose = jest.fn()
const transaction = {}
const mockTransactional = jest.fn<Promise<unknown>, [(em: object) => Promise<unknown>]>()

function command(customerEnabled = true) {
  const modules = [{ id: 'auth' }, ...(customerEnabled ? [{ id: 'customer_accounts' }] : [])]
  return withSessionRevocationCommand(modules)[0].cli![0]
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  mockDeleteStaff.mockResolvedValue(3)
  mockRevokeCustomer.mockResolvedValue(2)
  mockTransactional.mockImplementation((work) => work(transaction))
  mockCreateRequestContainer.mockResolvedValue({
    dispose: mockDispose,
    resolve(name: string) {
      if (name === 'em') return { transactional: mockTransactional }
      if (name === 'authService') return { deleteSessionsInScope: mockDeleteStaff }
      if (name === 'customerSessionService') return { revokeSessionsInScope: mockRevokeCustomer }
      throw new Error(`Unexpected registration: ${name}`)
    },
  })
})

afterEach(() => jest.restoreAllMocks())

it.each([
  [[]],
  [['--all', '--tenant', tenantId]],
  [['--tenant', 'invalid']],
  [['--tenant']],
  [['--all', '--all']],
  [['--tenant', tenantId, '--tenant', tenantId]],
  [['--all', '--unexpected']],
])('rejects invalid arguments before resolving database services (%j)', async (args) => {
  await expect(command().run(args)).rejects.toThrow()
  expect(mockCreateRequestContainer).not.toHaveBeenCalled()
})

it.each([
  [['--all'], null],
  [['--tenant', tenantId], tenantId],
  [[`--tenant=${tenantId.toUpperCase()}`], tenantId],
])('uses one transaction for both stores (%j)', async (args, scope) => {
  const entry = command()
  expect(entry.databaseAccess).toBe('tenant-or-maintenance')
  mockTransactional.mockImplementation(async (work) => {
    const result = await work(transaction)
    expect(process.stdout.write).not.toHaveBeenCalled()
    return result
  })

  await entry.run(args)

  expect(mockTransactional).toHaveBeenCalledTimes(1)
  expect(mockDeleteStaff).toHaveBeenCalledWith(scope, transaction)
  expect(mockRevokeCustomer).toHaveBeenCalledWith(scope, transaction)
  expect(process.stdout.write).toHaveBeenCalledWith('Revoked session rows: staff 3, customer 2\n')
})

it('reports when the optional portal module is disabled', async () => {
  await command(false).run(['--all'])
  expect(mockDeleteStaff).toHaveBeenCalledWith(null, transaction)
  expect(mockRevokeCustomer).not.toHaveBeenCalled()
  expect(process.stdout.write).toHaveBeenCalledWith(
    'Revoked session rows: staff 3, customer 0 (customer_accounts disabled)\n',
  )
})

it('propagates a store error without reporting success', async () => {
  mockRevokeCustomer.mockRejectedValue(new Error('Fixture write failure'))
  await expect(command().run(['--all'])).rejects.toThrow('Fixture write failure')
  expect(process.stdout.write).not.toHaveBeenCalled()
  expect(mockDispose).toHaveBeenCalledTimes(1)
})
