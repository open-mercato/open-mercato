export const scheduledPageSize = 100

export async function* scheduledPages<Row>(
  read: (after: string | undefined) => Promise<Row[]>,
  key: (row: Row) => string,
): AsyncGenerator<Row[]> {
  let after: string | undefined
  while (true) {
    const rows = await read(after)
    if (!rows.length) return
    yield rows
    if (rows.length < scheduledPageSize) return
    after = key(rows[rows.length - 1])
  }
}

export async function* scheduledRows<Row>(
  read: (after: string | undefined) => Promise<Row[]>,
  key: (row: Row) => string,
): AsyncGenerator<Row> {
  for await (const page of scheduledPages(read, key)) yield* page
}
