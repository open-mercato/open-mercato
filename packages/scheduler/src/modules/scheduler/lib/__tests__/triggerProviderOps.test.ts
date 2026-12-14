import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { readActiveSchedulerQueueJobs } from '../triggerProviderOps'

it('returns and releases the socket when Redis stalls before BullMQ is ready', async () => {
  const previousEnv = process.env
  let connection: Socket | undefined
  const server = createServer()
  const closed = new Promise<void>((resolve) => {
    server.once('connection', (socket) => {
      connection = socket
      socket.resume()
      socket.once('close', () => resolve())
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('[internal] Missing Redis test port')
  process.env = { ...previousEnv, QUEUE_REDIS_URL: `redis://127.0.0.1:${address.port}`, QUEUE_STRATEGY: 'async' }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const check = Promise.all([readActiveSchedulerQueueJobs(['unfinished']), closed]).then(([active]) => active)
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('[internal] History read or socket cleanup exceeded its deadline')), 2_500)
    })
    await expect(Promise.race([check, deadline])).resolves.toEqual(new Set())
  } finally {
    clearTimeout(timer)
    process.env = previousEnv
    connection?.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
