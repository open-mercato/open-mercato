// Minimal OTLP/HTTP sink: accepts every POST, appends bodies to a file.
import http from 'node:http'
import fs from 'node:fs'
const [port, outFile] = process.argv.slice(2)
http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    fs.appendFileSync(outFile, `\n### ${req.url}\n` + Buffer.concat(chunks).toString('utf8'))
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}')
  })
}).listen(Number(port), '127.0.0.1')
