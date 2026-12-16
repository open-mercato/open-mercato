#!/usr/bin/env node
/* Minimal localhost-only static server for reviewing the prototype: node serve.mjs [port] */
import { createServer } from 'node:http'
import { createReadStream, statSync } from 'node:fs'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.argv[2] || 8899)
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' }

createServer((req, res) => {
  let pathname
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    pathname = decodeURIComponent(url.pathname)
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('bad request')
    return
  }
  const path = normalize(pathname).replace(/^(\.\.[/\\])+/, '')
  const file = join(ROOT, path === '/' ? 'index.html' : path)
  if (file !== ROOT && !file.startsWith(ROOT + sep)) { res.writeHead(403); res.end(); return }
  let stats
  try { stats = statSync(file) } catch { res.writeHead(404); res.end('not found'); return }
  if (stats.isDirectory()) { res.writeHead(302, { Location: '/index.html' }); res.end(); return }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' })
  createReadStream(file).pipe(res)
}).listen(PORT, '127.0.0.1', () => console.log(`prototype at http://127.0.0.1:${PORT}/`))
