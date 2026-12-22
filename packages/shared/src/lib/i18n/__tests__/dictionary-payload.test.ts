import { deserializeDictionary, serializeDictionary } from '../dictionary-payload'

describe('locale dictionary transport', () => {
  it('round-trips every complete key and value, including names with both a translation and descendants', () => {
    const dict = Object.fromEntries([
      ['auth.login', 'Sign in'],
      ['auth.login.label', 'Use {{email}}'],
      ['single', ''],
      ['a.', 'trailing dot'],
      ['.leading', '한글'],
      ['a..nested', 'a "quoted" word\nand a newline'],
      ['a.constructor', 'custom label'],
      ['__proto__', 'translation'],
      ['constructor.__proto__', 'another translation'],
    ])
    const packed = serializeDictionary(dict)
    expect(serializeDictionary(dict)).toBe(packed)
    const received: typeof packed = [packed[0]]
    const unpacked = deserializeDictionary(received)
    expect(deserializeDictionary(received)).toBe(unpacked)
    expect(Object.entries(unpacked).sort()).toEqual(Object.entries(dict).sort())
    expect(Object.hasOwn(unpacked, 'missing')).toBe(false)
  })

  it('uses the newly resolved dictionary after an override or locale change', () => {
    const english = { 'example.title': 'Example' }
    const polish = { 'example.title': 'Przykład' }
    const override = { ...english, 'example.title': 'Custom' }
    for (const dict of [english, polish, override, english]) {
      expect(deserializeDictionary(serializeDictionary(dict))).toEqual(dict)
    }
  })
})
