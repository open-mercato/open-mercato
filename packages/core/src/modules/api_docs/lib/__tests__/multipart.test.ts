import { multipartBody, multipartFields } from '../multipart'

it('round trips a binary upload and text metadata through a runtime-generated boundary', async () => {
  const fields = multipartFields({
    properties: { upload: { format: 'binary' }, recordId: {}, optional: {} },
    required: ['upload', 'recordId'],
  })
  const values = new Map<string, string | File>([
    ['upload', new File([new Uint8Array([0, 1, 255])], 'test.bin')],
    ['recordId', 'abc=123'],
  ])
  const request = new Request('http://localhost/api/example', { method: 'POST', body: multipartBody(fields, values) })
  expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
  const body = await request.formData()
  expect(body.get('recordId')).toBe('abc=123')
  expect(body.has('optional')).toBe(false)
  const upload = body.get('upload')
  if (!upload || typeof upload === 'string') throw new Error('[internal] Missing file part')
  expect(upload.name).toBe('test.bin')
  expect(new Uint8Array(await upload.arrayBuffer())).toEqual(new Uint8Array([0, 1, 255]))
})


it.each(['example text', ['first', 'second'], null, 42])('ignores a non-record multipart example %p', (example) => {
  expect(multipartFields({ properties: { title: { default: 'Example' } } }, example)).toEqual([
    { name: 'title', file: false, required: false, initial: 'Example' },
  ])
})

it('retains declared object example fields', () => {
  expect(multipartFields(undefined, { title: 'Example' })).toEqual([
    { name: 'title', file: false, required: false, initial: 'Example' },
  ])
})
