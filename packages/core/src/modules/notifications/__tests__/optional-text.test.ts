/** Guards #14775: optional parts of notification texts were shown as raw `{name, select, …}` syntax. */
import fs from 'node:fs'
import path from 'node:path'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'

const MODULES = path.resolve(__dirname, '..', '..')
const texts = fs.readdirSync(MODULES).flatMap((moduleId) => {
  const dir = path.join(MODULES, moduleId, 'i18n')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((file) => file.endsWith('.json')).flatMap((file) => {
    const dict = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as Record<string, unknown>
    return Object.entries(dict)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && /\{\w+,\s*select,/.test(entry[1]))
      .map(([key, text]) => ({ name: `${moduleId}/${file} ${key}`, key, text }))
  })
})

it('finds texts with an optional part', () => {
  expect(texts.length).toBeGreaterThan(0)
})

it.each(texts)('$name renders without raw syntax, with and without the optional value', ({ key, text }) => {
  const t = createTranslator({ [key]: text })
  const names = [...new Set([...text.matchAll(/\{(\w+)/g)].map((match) => match[1]))]
  const optional = [...text.matchAll(/\{(\w+),\s*select,/g)].map((match) => match[1])
  const filled = Object.fromEntries(names.map((name) => [name, `<${name}>`]))
  const empty = { ...filled, ...Object.fromEntries(optional.map((name) => [name, ''])) }
  expect(t(key, filled)).not.toMatch(/[{}]|select/)
  expect(t(key, empty)).not.toMatch(/[{}]|select|\(\)/)
  for (const name of optional) {
    expect(t(key, filled)).toContain(`<${name}>`)
    expect(t(key, empty)).not.toContain(`<${name}>`)
  }
})
