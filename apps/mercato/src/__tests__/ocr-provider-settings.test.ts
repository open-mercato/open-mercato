import { ocrProviders } from '../providers/ocr'

describe('Ollama OCR deployment settings', () => {
  const originalEnv = process.env

  afterEach(() => {
    process.env = originalEnv
  })

  it.each([
    [' off ', 'ENABLED', false, true],
    ['on', 'disabled', true, false],
    ['invalid', undefined, undefined, undefined],
  ])('parses think=%s and allowPrivateHosts=%s', (think, allowPrivateHosts, expectedThink, expectedAllowPrivateHosts) => {
    process.env = { ...originalEnv }
    delete process.env.OLLAMA_OCR_THINK
    delete process.env.OLLAMA_OCR_ALLOW_PRIVATE_HOSTS
    if (think !== undefined) process.env.OLLAMA_OCR_THINK = think
    if (allowPrivateHosts !== undefined) process.env.OLLAMA_OCR_ALLOW_PRIVATE_HOSTS = allowPrivateHosts

    const ollama = ocrProviders.find((provider) => provider.id === 'open-mercato/ollama')
    expect(ollama?.settings()).toMatchObject({
      think: expectedThink,
      allowPrivateHosts: expectedAllowPrivateHosts,
    })
  })
})
