import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import Redis from 'ioredis'
import { readActiveSchedulerQueueJobs } from '../triggerProviderOps'

it('returns and releases the socket when Redis stalls before BullMQ is ready', async () => {
  const previousEnv = process.env
  let connection: Socket | undefined
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    connection = socket
    socket.resume()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('[internal] Missing Redis test port')
  process.env = { ...previousEnv, QUEUE_REDIS_URL: `redis://127.0.0.1:${address.port}`, QUEUE_STRATEGY: 'async' }
  const closed = Promise.withResolvers<void>()
  const disconnect = Redis.prototype.disconnect
  const watchDisconnect = jest.spyOn(Redis.prototype, 'disconnect').mockImplementation(function (this: Redis, reconnect) {
    this.once('end', closed.resolve)
    return disconnect.call(this, reconnect)
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const check = Promise.all([readActiveSchedulerQueueJobs(['unfinished']), closed.promise]).then(([active]) => active)
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('[internal] History read or socket cleanup exceeded its deadline')), 2_500)
    })
    await expect(Promise.race([check, deadline])).resolves.toEqual(new Set())
    expect(connection).toBeDefined()
  } finally {
    clearTimeout(timer)
    process.env = previousEnv
    watchDisconnect.mockRestore()
    connection?.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
