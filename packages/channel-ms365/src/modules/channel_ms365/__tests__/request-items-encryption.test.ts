/** @jest-environment node */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { defaultEncryptionMaps } from '../encryption'

const MODULE_ROOT = path.resolve(__dirname, '..')
const IMPORT_ENTITY_ID = 'channel_ms365:ms365_contact_import'

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === '__integration__' || entry === 'migrations' || entry === 'node_modules') continue
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...listSourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry)) files.push(full)
  }
  return files
}

describe('request_items is only written through the encrypted ORM path', () => {
  const sources = listSourceFiles(MODULE_ROOT).map((file) => ({
    file: path.relative(MODULE_ROOT, file),
    text: readFileSync(file, 'utf8'),
  }))

  it('declares request_items in the encryption map of the import entity', () => {
    const map = defaultEncryptionMaps.find((entry) => entry.entityId === IMPORT_ENTITY_ID)
    expect(map?.fields.map((field) => field.field)).toContain('request_items')
    const entities = sources.find((source) => source.file === path.join('data', 'entities.ts'))?.text ?? ''
    const importEntity = entities.split("@Entity({ tableName: 'channel_ms365_contact_imports' })")[1]?.split('@Entity(')[0] ?? ''
    expect(importEntity).toMatch(/export class Ms365ContactImport\b/)
    expect(importEntity).toContain("@Property({ name: 'request_items', type: 'json', nullable: true })")
  })

  it('never assigns request_items from raw SQL except to clear it, in any module source', () => {
    const offenders = sources.flatMap(({ file, text }) =>
      Array.from(text.matchAll(/request_items\s*=\s*([^,\s]+)/gi))
        .map((match) => match[1])
        .filter((value) => value.toLowerCase() !== 'null')
        .map((value) => `${file}: request_items = ${value}`))
    expect(offenders).toEqual([])
  })

  it('never inserts import rows with raw SQL or native ORM writes', () => {
    const offenders = sources
      .filter(({ text }) =>
        /insert\s+into\s+"?channel_ms365_contact_imports"?\s*\(/i.test(text)
        || /native(?:Insert|Update)\(\s*Ms365ContactImport\b/.test(text))
      .map(({ file }) => file)
    expect(offenders).toEqual([])
  })

  it('creates import rows only in the store, through em.create + flush', () => {
    const creators = sources
      .filter(({ text }) => /\.create\(\s*Ms365ContactImport\s*,/.test(text))
      .map(({ file }) => file)
    expect(creators).toEqual([path.join('lib', 'contact-import-store.ts')])
  })
})
