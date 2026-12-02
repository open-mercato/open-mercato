import fs from 'node:fs'
import path from 'node:path'
import {
  formatBytesDecimal,
  formatEstimatedRowsDecimal,
  formatSharePercent,
  resolveModuleChartColor,
} from '../formatters'

describe('database_usage UI formatters & frontend architecture contract', () => {
  it('formats arbitrarily large byte strings and estimated rows safely', () => {
    expect(formatBytesDecimal('0', 'en-US')).toBe('0 B')
    expect(formatBytesDecimal('512', 'en-US')).toBe('512 B')
    expect(formatBytesDecimal('1536', 'en-US')).toBe('1.50 KiB')
    expect(formatBytesDecimal('1073741824', 'en-US')).toBe('1.00 GiB')
    expect(formatBytesDecimal(null, 'en-US')).toBe('—')
    expect(formatEstimatedRowsDecimal('123456', 'en-US')).toBe('123,456')
    expect(formatEstimatedRowsDecimal(null, 'en-US')).toBe('—')
    expect(formatSharePercent(12.345, 'en-US')).toBe('12.35%')
    expect(formatSharePercent(null, 'en-US')).toBe('—')
  })

  it('assigns semantic chart CSS custom properties without raw hex colors', () => {
    const color = resolveModuleChartColor('audit_logs', ['audit_logs', 'auth'])
    expect(color).toContain('var(--chart-')
    expect(color).not.toMatch(/#[0-9a-f]{3,6}/i)
    expect(resolveModuleChartColor('__other__', [])).toContain('var(--chart-legend-gray')
  })

  it('keeps every client component file at or under 300 lines with strict server/client boundaries', () => {
    const componentsDir = path.resolve(__dirname, '..')
    const files = fs
      .readdirSync(componentsDir)
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))

    for (const file of files) {
      const content = fs.readFileSync(path.join(componentsDir, file), 'utf8')
      const lineCount = content.split('\n').length
      expect(lineCount).toBeLessThanOrEqual(300)
      expect(content).not.toMatch(/from\s+['"][^'"]*lib\/(collector|inventory|snapshotService|authorization)/)
      expect(content).not.toMatch(/from\s+['"]@mikro-orm\//)
      expect(content).not.toMatch(/from\s+['"]pg['"]/)
    }

    const pagePath = path.resolve(componentsDir, '..', 'backend', 'config', 'database-usage', 'page.tsx')
    const pageContent = fs.readFileSync(pagePath, 'utf8')
    expect(pageContent).not.toMatch(/['"]use client['"]/)
  })
})
