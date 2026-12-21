import {
  buildInventoryImportTemplateCsv,
  countMappedColumns,
  detectColumnMappings,
  InventoryImportMappingError,
  mapCsvRowsToImportRawRows,
  mapCsvRowsWithMappings,
  parseCsvText,
  parseInventoryImportCsv,
} from '../inventoryImportCsv'

describe('inventoryImportCsv', () => {
  it('parses quoted CSV cells with commas and escaped quotes', () => {
    const text = 'warehouse_code,location_code,sku,quantity\n"WH-1","A-01","SKU, ""special""","10"'
    const parsed = parseCsvText(text)
    expect(parsed.headers).toEqual(['warehouse_code', 'location_code', 'sku', 'quantity'])
    expect(parsed.rows).toEqual([['WH-1', 'A-01', 'SKU, "special"', '10']])
  })

  it('parses semicolon-separated CSV saved by Excel under a comma-decimal locale', () => {
    const text =
      'warehouse_code;location_code;sku;quantity;lot_number;serial_number\r\nG_001;R1;"LO;SENS, 10M";1;;\r\n'
    const parsed = parseCsvText(text)
    expect(parsed.headers).toEqual([
      'warehouse_code',
      'location_code',
      'sku',
      'quantity',
      'lot_number',
      'serial_number',
    ])
    expect(parsed.rows).toEqual([['G_001', 'R1', 'LO;SENS, 10M', '1', '', '']])
    expect(parseInventoryImportCsv(text)).toEqual([
      { warehouseCode: 'G_001', locationCode: 'R1', sku: 'LO;SENS, 10M', quantity: '1' },
    ])
  })

  it('keeps splitting on commas when the header has more commas than semicolons', () => {
    const text = '# notes; with; semicolons\nwarehouse_code,location_code,"sku;code",quantity\nWH-1,A-01,SKU;1,5\n'
    const parsed = parseCsvText(text)
    expect(parsed.headers).toEqual(['warehouse_code', 'location_code', 'sku;code', 'quantity'])
    expect(parsed.rows).toEqual([['WH-1', 'A-01', 'SKU;1', '5']])
  })

  it('keeps splitting on commas when an ignored column has more semicolons than the header has commas', () => {
    const text = 'sku,quantity,remarks; please; verify; before import\nSKU-1,5,looks fine\n'
    const parsed = parseCsvText(text)
    expect(parsed.headers).toEqual(['sku', 'quantity', 'remarks; please; verify; before import'])
    expect(parsed.rows).toEqual([['SKU-1', '5', 'looks fine']])
    expect(parseInventoryImportCsv(text)).toEqual([{ sku: 'SKU-1', quantity: '5' }])
  })

  it.each([
    'Notes;sku;qty;lot;serial;warehouse',
    'Notes;sku;qty;lot;serial;warehouse;location',
  ])('prefers the comma mapping and row width for an ignored header containing aliases (%s)', (ignoredHeader) => {
    const csv = `warehouse_code,location_code,sku,quantity,${ignoredHeader}\nWH-1,A-01,SKU-1,5,OK\n`

    expect(parseInventoryImportCsv(csv)).toEqual([
      { warehouseCode: 'WH-1', locationCode: 'A-01', sku: 'SKU-1', quantity: '5' },
    ])
  })

  it('uses commas when the required mappings and matching row widths are tied', () => {
    expect(parseCsvText('sku,quantity;sku\nSKU-1,5;SKU-2')).toEqual({
      headers: ['sku', 'quantity;sku'],
      rows: [['SKU-1', '5;SKU-2']],
    })
  })

  it('detects the separator from the header after blank, empty-cell, and comment lines', () => {
    const text = '\r\n;;;\r\n""\r\n# c, d\r\nwarehouse_code;sku\r\nW;S,1\r\n'
    const parsed = parseCsvText(text)
    expect(parsed.headers).toEqual(['warehouse_code', 'sku'])
    expect(parsed.rows).toEqual([['W', 'S,1']])
  })

  it('detects semicolons after a multiline quoted header and preserves escaped quotes in values', () => {
    const text = '"supplier\nremarks";sku;quantity\r\nfrom warehouse;"ACME ""A;B"", kit";1,5\r\n'

    expect(parseInventoryImportCsv(text)).toEqual([{ sku: 'ACME "A;B", kit', quantity: '1,5' }])
  })

  it('maps headers to import row fields with aliases', () => {
    const rows = mapCsvRowsToImportRawRows(
      ['warehouse', 'location', 'variant_sku', 'on_hand', 'lot'],
      [['MAIN', 'BIN-1', 'SKU-001', '25', 'LOT-A']],
    )
    expect(rows).toEqual([
      {
        warehouseCode: 'MAIN',
        locationCode: 'BIN-1',
        sku: 'SKU-001',
        quantity: '25',
        lotNumber: 'LOT-A',
      },
    ])
  })

  it('builds an inventory import template with headers, sample row, and doc comments', () => {
    const csv = buildInventoryImportTemplateCsv()
    expect(csv).toContain('warehouse_code,location_code,sku,quantity,lot_number,serial_number')
    expect(csv).toContain('WH-MAIN,BIN-A01,SKU-001,10,,')
    expect(csv).toContain('# warehouse_code')
    const rows = parseInventoryImportCsv(csv)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ warehouseCode: 'WH-MAIN', locationCode: 'BIN-A01', sku: 'SKU-001', quantity: '10' })
  })

  it('parses end-to-end inventory import CSV with data rows', () => {
    const csv = 'warehouse_code,location_code,sku,quantity\nWH-MAIN,A-01-01,SKU-001,100\n'
    const rows = parseInventoryImportCsv(csv)
    expect(rows).toEqual([
      {
        warehouseCode: 'WH-MAIN',
        locationCode: 'A-01-01',
        sku: 'SKU-001',
        quantity: '100',
      },
    ])
  })

  it('detects mapped and skipped CSV columns', () => {
    const mappings = detectColumnMappings([
      'sku',
      'quantity',
      'location',
      'price',
      'variant_sku',
    ])
    expect(mappings).toEqual([
      { csvColumn: 'sku', columnIndex: 0, targetField: 'sku', status: 'mapped' },
      { csvColumn: 'quantity', columnIndex: 1, targetField: 'quantity', status: 'mapped' },
      { csvColumn: 'location', columnIndex: 2, targetField: 'locationCode', status: 'mapped' },
      { csvColumn: 'price', columnIndex: 3, targetField: null, status: 'skipped' },
      { csvColumn: 'variant_sku', columnIndex: 4, targetField: 'sku', status: 'mapped' },
    ])
    expect(countMappedColumns(mappings)).toBe(4)
  })

  it('applies user column mappings over auto-detected aliases', () => {
    const headers = ['item_code', 'qty', 'bin']
    const rows = [['SKU-001', '12', 'A-01']]
    const mappings = [
      { csvColumn: 'item_code', targetField: 'sku' as const, status: 'mapped' as const },
      { csvColumn: 'qty', targetField: 'quantity' as const, status: 'mapped' as const },
      { csvColumn: 'bin', targetField: 'locationCode' as const, status: 'mapped' as const },
    ]
    expect(mapCsvRowsWithMappings(headers, rows, mappings)).toEqual([
      {
        sku: 'SKU-001',
        quantity: '12',
        locationCode: 'A-01',
      },
    ])
  })

  it('selects the exact duplicate quantity column by position and leaves the other usable when skipped', () => {
    const parsed = parseCsvText('warehouse_code,location_code,sku,quantity,quantity\nWH,A,X,4,40\n')
    const detected = detectColumnMappings(parsed.headers)

    const keepFirst = detected.map((mapping) =>
      mapping.columnIndex === 4 ? { ...mapping, targetField: null, status: 'skipped' as const } : mapping,
    )
    expect(mapCsvRowsWithMappings(parsed.headers, parsed.rows, keepFirst)).toEqual([
      { warehouseCode: 'WH', locationCode: 'A', sku: 'X', quantity: '4' },
    ])

    const keepSecond = detected.map((mapping) =>
      mapping.columnIndex === 3 ? { ...mapping, targetField: null, status: 'skipped' as const } : mapping,
    )
    expect(mapCsvRowsWithMappings(parsed.headers, parsed.rows, keepSecond)).toEqual([
      { warehouseCode: 'WH', locationCode: 'A', sku: 'X', quantity: '40' },
    ])

    expect(
      mapCsvRowsWithMappings(parsed.headers, parsed.rows, [
        { csvColumn: 'quantity', columnIndex: 3, targetField: 'quantity', status: 'mapped' },
      ]),
    ).toEqual([
      { warehouseCode: 'WH', locationCode: 'A', sku: 'X', quantity: '4' },
    ])

    expect(
      mapCsvRowsWithMappings(parsed.headers, parsed.rows, [
        { csvColumn: 'quantity', columnIndex: 3, targetField: null, status: 'skipped' },
      ]),
    ).toEqual([
      { warehouseCode: 'WH', locationCode: 'A', sku: 'X', quantity: '40' },
    ])
  })

  it('rejects duplicate headers in automatic mapping and ambiguous legacy name-based mappings', () => {
    expect(() =>
      parseInventoryImportCsv('warehouse_code,location_code,sku,quantity,quantity\nWH,A,X,4,40\n'),
    ).toThrow(InventoryImportMappingError)

    expect(() =>
      parseInventoryImportCsv('warehouse_code,location_code,sku, quantity ,quantity\nWH,A,X,4,40\n'),
    ).toThrow(/columns 4, 5/)

    expect(() =>
      mapCsvRowsWithMappings(
        ['warehouse_code', 'location_code', 'sku', 'quantity', 'quantity'],
        [['WH', 'A', 'X', '4', '40']],
        [{ csvColumn: 'quantity', targetField: 'quantity', status: 'mapped' }],
      ),
    ).toThrow(/Ambiguous CSV column mapping for "quantity" \(columns 4, 5\)/)
  })

  it('disambiguates blank generated labels colliding with literal Column N headers in both directions', () => {
    const blankFirst = parseCsvText('warehouse_code,,Column 2,location_code,sku,quantity\nWH,from-blank,from-literal,A,X,4\n')
    expect(blankFirst.headers).toEqual(['warehouse_code', 'Column 2', 'Column 2', 'location_code', 'sku', 'quantity'])

    const mapBlankFirst = detectColumnMappings(blankFirst.headers).map((mapping) =>
      mapping.columnIndex === 1
        ? { ...mapping, targetField: 'lotNumber' as const, status: 'mapped' as const }
        : mapping,
    )
    expect(mapCsvRowsWithMappings(blankFirst.headers, blankFirst.rows, mapBlankFirst)).toEqual([
      { warehouseCode: 'WH', lotNumber: 'from-blank', locationCode: 'A', sku: 'X', quantity: '4' },
    ])

    const literalFirst = parseCsvText('warehouse_code,Column 3,,location_code,sku,quantity\nWH,from-literal,from-blank,A,X,4\n')
    expect(literalFirst.headers).toEqual(['warehouse_code', 'Column 3', 'Column 3', 'location_code', 'sku', 'quantity'])

    const mapBlankLast = detectColumnMappings(literalFirst.headers).map((mapping) =>
      mapping.columnIndex === 2
        ? { ...mapping, targetField: 'lotNumber' as const, status: 'mapped' as const }
        : mapping,
    )
    expect(mapCsvRowsWithMappings(literalFirst.headers, literalFirst.rows, mapBlankLast)).toEqual([
      { warehouseCode: 'WH', lotNumber: 'from-blank', locationCode: 'A', sku: 'X', quantity: '4' },
    ])

    expect(() =>
      mapCsvRowsWithMappings(
        blankFirst.headers,
        blankFirst.rows,
        [{ csvColumn: 'Column 2', targetField: 'lotNumber', status: 'mapped' }],
      ),
    ).toThrow(/columns 2, 3/)
  })

  it('strips a leading UTF-8 BOM before parsing quoted duplicate headers and comment lines', () => {
    const bomQuotedDup = '\uFEFF"quantity",warehouse_code,location_code,sku,"quantity"\n4,WH,A,X,40\n'
    const parsed = parseCsvText(bomQuotedDup)
    expect(parsed.headers).toEqual(['quantity', 'warehouse_code', 'location_code', 'sku', 'quantity'])
    expect(() => parseInventoryImportCsv(bomQuotedDup)).toThrow(/columns 1, 5/)

    const bomComment = '\uFEFF# header comment\nwarehouse_code,location_code,sku,quantity\nWH,A,X,9\n'
    expect(parseInventoryImportCsv(bomComment)).toEqual([
      { warehouseCode: 'WH', locationCode: 'A', sku: 'X', quantity: '9' },
    ])
  })

  it('rejects blank legacy names without columnIndex and handles non-integer columnIndex safely', () => {
    expect(() =>
      mapCsvRowsWithMappings(
        ['warehouse_code', '', 'sku', 'quantity'],
        [['WH', 'lot-1', 'X', '4']],
        [{ csvColumn: '   ', targetField: 'lotNumber', status: 'mapped' }],
      ),
    ).toThrow(/columns 2/)

    expect(() =>
      mapCsvRowsWithMappings(
        ['warehouse_code', 'sku'],
        [['WH', 'X']],
        [{ csvColumn: 'sku', columnIndex: 1.5, targetField: 'sku', status: 'mapped' }],
      ),
    ).toThrow(/Invalid column position 2\.5/)
  })
})
