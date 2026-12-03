import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'

export async function forEachLine(path, onLine) {
  const source = createReadStream(path)
  const stream = path.endsWith('.gz') ? source.pipe(createGunzip()) : source
  source.on('error', (error) => stream.destroy(error))
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let truncated = null
  try {
    for await (const chunk of stream) {
      pending += decoder.write(chunk)
      let newline = pending.indexOf('\n')
      let offset = 0
      while (newline >= 0) {
        const line = pending.charCodeAt(newline - 1) === 13 ? pending.slice(offset, newline - 1) : pending.slice(offset, newline)
        if (line) onLine(line)
        offset = newline + 1
        newline = pending.indexOf('\n', offset)
      }
      pending = pending.slice(offset)
    }
    pending += decoder.end()
    if (pending) onLine(pending.endsWith('\r') ? pending.slice(0, -1) : pending)
  } catch (error) {
    if (error.code === 'ENOENT') throw error
    truncated = error.code ?? error.message
  }
  return { truncated }
}
