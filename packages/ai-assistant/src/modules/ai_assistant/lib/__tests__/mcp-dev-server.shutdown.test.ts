import { createServer, get, type Server, type ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { runMcpDevServer } from '../mcp-dev-server'
import { DEFAULT_MCP_EXPOSURE_CONFIG } from '../mcp-exposure'

jest.mock('node:http', () => {
  const actual = jest.requireActual('node:http')
  return { ...actual, createServer: jest.fn(actual.createServer) }
})
jest.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ dispose: jest.fn().mockResolvedValue(undefined), resolve: jest.fn() }),
}))
jest.mock('@open-mercato/shared/lib/db/mikro', () => ({ getOrm: jest.fn() }))
jest.mock('../api-endpoint-index', () => ({ loadRichOpenApiSpec: jest.fn() }))
jest.mock('../entity-graph', () => ({
  extractEntityGraph: async () => ({ nodes: [], edges: [] }),
  cacheEntityGraph: jest.fn(),
  getCachedEntityGraph: jest.fn(),
}))
jest.mock('../entity-index', () => ({ indexEntitiesForSearch: jest.fn() }))
jest.mock('../mcp-dev-key-resolution', () => ({ getApiKeyFromMcpJson: async () => 'test-key' }))
jest.mock('../auth', () => ({
  authenticateMcpRequest: async () => ({ success: true, features: [], isSuperAdmin: false }),
  extractApiKeyFromHeaders: (headers: Record<string, string>) => headers['x-api-key'],
}))
jest.mock('../tool-executor', () => ({ executeTool: jest.fn() }))
jest.mock('../tool-loader', () => ({ loadAllModuleTools: jest.fn(), indexToolsForSearch: jest.fn() }))

const signals = ['SIGINT', 'SIGTERM'] as const
type ShutdownSignal = (typeof signals)[number]

describe('MCP development server shutdown', () => {
  const originalListeners = (signal: ShutdownSignal) => process.listeners(signal)
  let startupListeners: ReturnType<typeof originalListeners>[]
  let server: Server | undefined
  let running: Promise<void> | undefined
  let closeTransport: jest.Mock<Promise<void>, []>
  let handleRequest: jest.Mock<void, [unknown, ServerResponse]>

  beforeEach(() => {
    startupListeners = signals.map(originalListeners)
    closeTransport = jest.fn(async () => {})
    handleRequest = jest.fn((request: unknown, response: ServerResponse) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.flushHeaders()
    })
    jest.mocked(StreamableHTTPServerTransport).mockImplementation(() => ({
      start: async () => {},
      close: closeTransport,
      handleRequest,
    }) as unknown as StreamableHTTPServerTransport)
  })

  afterEach(() => {
    if (server?.listening) server.close()
    server?.closeAllConnections()
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!startupListeners[index].includes(listener)) process.off(signal, listener)
      }
    })
    jest.restoreAllMocks()
    server = undefined
    running = undefined
  })

  function startServer() {
    const actual = jest.requireActual<typeof import('node:http')>('node:http')
    const listening = new Promise<{ port: number; httpServer: Server }>((resolve) => {
      jest.mocked(createServer).mockImplementationOnce((options, listener) => {
        const httpServer = actual.createServer(options, listener)
        const listen = httpServer.listen.bind(httpServer)
        jest.spyOn(httpServer, 'listen').mockImplementation(() => listen(0, '127.0.0.1', () => {
          const address = httpServer.address()
          if (address && typeof address !== 'string') resolve({ port: address.port, httpServer })
        }))
        server = httpServer
        return httpServer
      })
    })
    running = runMcpDevServer({ exposureConfig: DEFAULT_MCP_EXPOSURE_CONFIG })
    return listening
  }

  function sendSignal(signal: ShutdownSignal) {
    const priorListeners = startupListeners[signals.indexOf(signal)]
    const added = process.listeners(signal).filter((listener) => !priorListeners.includes(listener))
    expect(added).toHaveLength(1)
    added[0](signal)
  }

  function openStream(port: number) {
    return new Promise<{ closed: Promise<void>; disconnect: () => void }>((resolve, reject) => {
      const request = get({
        host: '127.0.0.1',
        port,
        path: '/mcp',
        agent: false,
        headers: { 'x-api-key': 'test-key' },
      }, (response) => {
        const closed = new Promise<void>((complete) => response.once('close', complete))
        response.resume()
        resolve({ closed, disconnect: () => request.destroy() })
      })
      request.once('error', reject)
    })
  }

  it('closes the active stream and handles repeated shutdown signals once', async () => {
    const { port, httpServer } = await startServer()
    const closeServer = jest.spyOn(httpServer, 'close')
    const forceClose = jest.spyOn(httpServer, 'closeAllConnections')
    const stream = await openStream(port)
    closeTransport.mockImplementation(async () => {
      handleRequest.mock.calls[0][1].end()
    })

    sendSignal('SIGINT')
    sendSignal('SIGINT')
    sendSignal('SIGTERM')

    expect(closeServer).toHaveBeenCalledTimes(1)
    expect(closeTransport).toHaveBeenCalledTimes(1)
    await Promise.all([running, stream.closed])
    expect(httpServer.listening).toBe(false)
    expect(forceClose).not.toHaveBeenCalled()
    expect(signals.map(originalListeners)).toEqual(startupListeners)
  })

  it('closes the HTTP connection at the shutdown deadline when transport close stalls', async () => {
    const { port, httpServer } = await startServer()
    const stream = await openStream(port)
    closeTransport.mockImplementation(() => new Promise<void>(() => {}))
    const forceClose = jest.spyOn(httpServer, 'closeAllConnections')

    sendSignal('SIGTERM')
    await Promise.all([running, stream.closed])

    expect(closeTransport).toHaveBeenCalledTimes(1)
    expect(forceClose).toHaveBeenCalledTimes(1)
    expect(httpServer.listening).toBe(false)
  })

  it('releases the transport when a client disconnects before shutdown', async () => {
    const { port } = await startServer()
    const stream = await openStream(port)
    const responseClosed = new Promise<void>((resolve) => handleRequest.mock.calls[0][1].once('close', resolve))

    stream.disconnect()

    await responseClosed
    expect(closeTransport).toHaveBeenCalledTimes(1)
    sendSignal('SIGINT')
    await running
    expect(closeTransport).toHaveBeenCalledTimes(1)
  })
})
