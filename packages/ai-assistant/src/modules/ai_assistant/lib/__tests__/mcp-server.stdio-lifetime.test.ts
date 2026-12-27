import { PassThrough } from 'node:stream'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { serveStdio } from '../mcp-server'

function fixture() {
  const input = new PassThrough()
  const transport = new StdioServerTransport(input, new PassThrough())
  const server = {
    connect: jest.fn(async () => transport.start()),
    close: jest.fn(async () => transport.close()),
    onclose: undefined as (() => void) | undefined,
  }
  return { input, transport, server }
}

describe('stdio server lifetime', () => {
  it('keeps the CLI alive after the handshake and releases listeners on EOF', async () => {
    const { input, transport, server } = fixture()
    const signalListeners = process.listenerCount('SIGTERM')
    const done = jest.fn()
    const running = serveStdio(server, transport, input).then(done)
    await new Promise(resolve => setImmediate(resolve))
    expect(server.connect).toHaveBeenCalledWith(transport)
    expect(done).not.toHaveBeenCalled()
    input.end()
    await running
    expect(done).toHaveBeenCalledTimes(1)
    expect(server.close).toHaveBeenCalledTimes(1)
    expect(input.listenerCount('end')).toBe(0)
    expect(process.listenerCount('SIGTERM')).toBe(signalListeners)
  })

  it('resolves once when the SDK closes before EOF', async () => {
    const { input, transport, server } = fixture()
    const running = serveStdio(server, transport, input)
    await transport.close()
    server.onclose?.()
    await running
    expect(server.close).not.toHaveBeenCalled()
    expect(input.listenerCount('end')).toBe(0)
  })

  it('propagates connection failures and still releases the signal handlers', async () => {
    const { input, transport, server } = fixture()
    const listeners = process.listenerCount('SIGINT')
    server.connect.mockRejectedValueOnce(new Error('failed to connect'))
    await expect(serveStdio(server, transport, input)).rejects.toThrow('failed to connect')
    expect(server.close).toHaveBeenCalledTimes(1)
    expect(process.listenerCount('SIGINT')).toBe(listeners)
  })
})
