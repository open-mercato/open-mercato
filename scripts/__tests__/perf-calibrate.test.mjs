import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { calibrate, publishableUrl } from '../../perf/scripts/calibrate.mjs'

test('publishableUrl hides the host and credentials but keeps scheme, port and path', () => {
  assert.equal(publishableUrl('https://203.0.113.7:8443/api/healthz'), 'https://<sut>:8443/api/healthz')
  assert.equal(publishableUrl('https://user:secret@perf.example.com/api/healthz?token=abc'), 'https://<sut>/api/healthz')
  assert.equal(publishableUrl('http://[2001:db8::1]:3000/api/healthz'), 'http://<sut>:3000/api/healthz')
})

test('calibrate measures the real target but never records its host', async (context) => {
  const requested = []
  const server = createServer((request, response) => {
    requested.push(request.url)
    response.end('ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => server.close())
  const { port } = server.address()

  const result = await calibrate(`http://127.0.0.1:${port}`, { samples: 2 })

  assert.equal(result.failures, 0)
  assert.equal(requested.length, 3)
  assert.equal(result.url, `http://<sut>:${port}/api/healthz`)
  assert.equal(JSON.stringify(result).includes('127.0.0.1'), false)
})
