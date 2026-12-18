import { ensureColumns, serializeExport } from '../exporters'

describe('CRUD export serializers', () => {
  it('neutralizes spreadsheet formula prefixes in CSV string cells', () => {
    const serialized = serializeExport({
      columns: [
        { field: 'name', header: 'Name' },
        { field: 'note', header: 'Note' },
        { field: 'balance', header: 'Balance' },
      ],
      rows: [
        {
          name: "=cmd|'/c calc'!A1",
          note: '@SUM(A1:A2)',
          balance: -42,
        },
        {
          name: '\t=HYPERLINK("https://example.invalid")',
          note: '\r+1+1',
          balance: '-7',
        },
      ],
    }, 'csv')

    expect(serialized.body.split('\n')).toEqual([
      'Name,Note,Balance',
      "'=cmd|'/c calc'!A1,'@SUM(A1:A2),-42",
      '"\'\t\'=HYPERLINK(""https://example.invalid"")","\'\r\'+1+1",\'-7',
    ])
  })

  it('neutralizes formulas after semicolons in CSV while leaving JSON unchanged', () => {
    const prepared = {
      columns: [{ field: 'name', header: 'Name' }],
      rows: [{ name: 'x;=1+1;y' }],
    }
    expect(serializeExport(prepared, 'csv').body.split('\n')).toEqual([
      'Name',
      `"x;'=1+1;y"`,
    ])
    expect(JSON.parse(serializeExport(prepared, 'json').body)).toEqual([
      { Name: 'x;=1+1;y' },
    ])
  })

  it('escapes and neutralizes CSV header cells the same way as data cells', () => {
    const serialized = serializeExport({
      columns: [
        { field: 'company', header: 'Name, Inc.' },
        { field: 'formula', header: '=HEADER' },
        { field: 'plain', header: 'Balance' },
      ],
      rows: [
        { company: 'Acme', formula: 'ok', plain: 1 },
      ],
    }, 'csv')

    expect(serialized.body.split('\n')).toEqual([
      '"Name, Inc.",\'=HEADER,Balance',
      'Acme,ok,1',
    ])
  })

  describe('native vs custom field header collision handling (CRUD-06)', () => {
    it('keeps non-colliding custom field headers unchanged', () => {
      const rows = [{ title: 'Desk', cf_vendor_title: 'Supplier desk' }]
      const columns = ensureColumns(rows)
      expect(columns).toEqual([
        { field: 'title', header: 'Title' },
        { field: 'cf_vendor_title', header: 'Vendor Title' },
      ])
      const parsed = JSON.parse(serializeExport({ columns, rows }, 'json').body)
      expect(parsed).toEqual([{ Title: 'Desk', 'Vendor Title': 'Supplier desk' }])
    })

    it('preserves both native and custom values across JSON, CSV, XML, and Markdown on collision', () => {
      const rows = [{ title: 'Desk', cf_title: 'Supplier desk' }]
      const columns = ensureColumns(rows)
      expect(columns).toEqual([
        { field: 'title', header: 'Title' },
        { field: 'cf_title', header: 'Title (cf_title)' },
      ])

      const jsonRows = JSON.parse(serializeExport({ columns, rows }, 'json').body)
      expect(jsonRows).toEqual([{ Title: 'Desk', 'Title (cf_title)': 'Supplier desk' }])

      const csvLines = serializeExport({ columns, rows }, 'csv').body.split('\n')
      expect(csvLines).toEqual(['Title,Title (cf_title)', 'Desk,Supplier desk'])

      const xmlBody = serializeExport({ columns, rows }, 'xml').body
      expect(xmlBody).toContain('<title>Desk</title>')
      expect(xmlBody).toContain('<cf_title>Supplier desk</cf_title>')

      const mdLines = serializeExport({ columns, rows }, 'markdown').body.split('\n')
      expect(mdLines[0]).toBe('| Title | Title (cf_title) |')
      expect(mdLines[2]).toBe('| Desk | Supplier desk |')
    })

    it('handles sparse columns introduced in a later row regardless of key discovery order', () => {
      const rows = [
        { cf_title: 'Supplier only' },
        { title: 'Native desk', cf_title: 'Supplier desk' },
      ]
      const columns = ensureColumns(rows)
      expect(columns).toEqual([
        { field: 'cf_title', header: 'Title (cf_title)' },
        { field: 'title', header: 'Title' },
      ])
      const jsonRows = JSON.parse(serializeExport({ columns, rows }, 'json').body)
      expect(jsonRows).toEqual([
        { 'Title (cf_title)': 'Supplier only' },
        { 'Title (cf_title)': 'Supplier desk', Title: 'Native desk' },
      ])
    })

    it('disambiguates duplicate configured headers and XML tags across all formats', () => {
      const prepared = {
        columns: [
          { field: 'foo_bar', header: 'Label' },
          { field: 'foo bar', header: 'Label' },
        ],
        rows: [{ foo_bar: 'first', 'foo bar': 'second' }],
      }
      const jsonRows = JSON.parse(serializeExport(prepared, 'json').body)
      expect(Object.values(jsonRows[0])).toEqual(['first', 'second'])
      const xmlBody = serializeExport(prepared, 'xml').body
      expect(xmlBody).toContain('<foo_bar>first</foo_bar>')
      expect(xmlBody).toContain('<foo_bar_2>second</foo_bar_2>')
    })
  })
  it('quotes semicolons in headers and values without changing safe ordinary text', () => {
    const serialized = serializeExport({
      columns: [{ field: 'name', header: 'Name; Region' }, { field: 'quantity', header: 'Quantity' }],
      rows: [{ name: 'Acme; North', quantity: -2 }],
    }, 'csv')
    expect(serialized.body).toBe('"Name; Region",Quantity\n"Acme; North",-2')
  })

  it('exports opt-in semicolon CSV with UTF-8 BOM, quote doubling and embedded newlines', () => {
    const prepared = {
      columns: [{ field: 'label', header: 'Label; region' }, { field: 'amount', header: 'Amount' }],
      rows: [{ label: 'Łódź; "North"\r\n東京', amount: -2 }],
    }
    expect(serializeExport(prepared, 'csv', { delimiter: ';', utf8Bom: true }).body)
      .toBe('\uFEFF"Label; region";Amount\n"Łódź; ""North""\r\n東京";-2')
    expect(serializeExport(prepared, 'csv').body)
      .toBe('"Label; region",Amount\n"Łódź; ""North""\r\n東京",-2')
  })

  it('keeps formula protection, safe structured values and default signatures in both CSV dialects', () => {
    const prepared = {
      columns: [{ field: 'label', header: '=Header' }, { field: 'details', header: 'Details' }],
      rows: [{ label: 'x;=1+1', details: { site: 'North; Annex' } }],
    }
    expect(serializeExport(prepared, 'csv', { delimiter: ';' }).body)
      .toBe(`'=Header;Details\n"x;'=1+1";"{""site"":""North; Annex""}"`)
    expect(serializeExport(prepared, 'csv', { delimiter: ',' }))
      .toEqual(serializeExport(prepared, 'csv'))
    for (const format of ['json', 'xml', 'markdown'] as const) {
      expect(serializeExport(prepared, format, { delimiter: ';', utf8Bom: true }))
        .toEqual(serializeExport(prepared, format))
    }
  })

})
