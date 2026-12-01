import type { EntityManager } from '@mikro-orm/postgresql'

export async function debugSalesAnalyticsData(
  em: EntityManager,
  { tenantId, organizationId }: { tenantId: string; organizationId: string | null },
  writeOutput: (...values: unknown[]) => void,
): Promise<void> {
  const conn = em.getConnection()

  writeOutput('Checking analytics data...\n')

  const ordersResult = await conn.execute(
    `SELECT COUNT(*) as total, MIN(placed_at) as earliest, MAX(placed_at) as latest
     FROM sales_orders
     WHERE tenant_id = ? AND order_number LIKE 'SO-ANALYTICS-%'`,
    [tenantId]
  )
  writeOutput('Orders summary:', ordersResult[0])

  const recentOrders = await conn.execute(
    `SELECT order_number, placed_at, status, grand_total_gross_amount::numeric as total
     FROM sales_orders
     WHERE tenant_id = ? AND order_number LIKE 'SO-ANALYTICS-%'
     ORDER BY placed_at DESC LIMIT 5`,
    [tenantId]
  )
  writeOutput('\nRecent orders:', recentOrders)

  const januaryOrders = await conn.execute(
    `SELECT COUNT(*) as count, SUM(grand_total_gross_amount::numeric) as total
     FROM sales_orders
     WHERE tenant_id = ?
       AND order_number LIKE 'SO-ANALYTICS-%'
       AND placed_at >= '2026-01-01'
       AND placed_at <= '2026-01-31 23:59:59'`,
    [tenantId]
  )
  writeOutput('\nJanuary 2026 orders:', januaryOrders[0])

  const allOrders = await conn.execute(
    `SELECT COUNT(*) as count
     FROM sales_orders
     WHERE tenant_id = ?`,
    [tenantId]
  )
  writeOutput('\nTotal orders in tenant:', allOrders[0])

  const orgCheck = await conn.execute(
    `SELECT organization_id, COUNT(*) as count
     FROM sales_orders
     WHERE tenant_id = ? AND order_number LIKE 'SO-ANALYTICS-%'
     GROUP BY organization_id`,
    [tenantId]
  )
  writeOutput('\nOrders by organization:', orgCheck)

  if (organizationId) {
    const orgOrders = await conn.execute(
      `SELECT COUNT(*) as count, SUM(grand_total_gross_amount::numeric) as total
       FROM sales_orders
       WHERE tenant_id = ?
         AND organization_id = ?
         AND placed_at >= '2026-01-01'
         AND placed_at <= '2026-01-31 23:59:59'`,
      [tenantId, organizationId]
    )
    writeOutput(`\nJanuary orders for org ${organizationId}:`, orgOrders[0])
  }

  // Check for NULL placed_at
  const nullPlacedAt = await conn.execute(
    `SELECT COUNT(*) as count
     FROM sales_orders
     WHERE tenant_id = ? AND placed_at IS NULL`,
    [tenantId]
  )
  writeOutput('\nOrders with NULL placed_at:', nullPlacedAt[0])

  // Check non-analytics orders
  const nonAnalytics = await conn.execute(
    `SELECT order_number, placed_at, status, organization_id, grand_total_gross_amount::numeric as total
     FROM sales_orders
     WHERE tenant_id = ? AND order_number NOT LIKE 'SO-ANALYTICS-%'
     ORDER BY placed_at DESC NULLS LAST LIMIT 10`,
    [tenantId]
  )
  writeOutput('\nNon-analytics orders:', nonAnalytics)

  // Simulate widget query
  writeOutput('\n--- Simulating widget query for this_month ---')
  const widgetQuery = await conn.execute(
    `SELECT COALESCE(SUM(grand_total_gross_amount::numeric), 0) AS value
     FROM sales_orders
     WHERE tenant_id = ?
       AND organization_id = ANY(?::uuid[])
       AND deleted_at IS NULL
       AND placed_at >= '2026-01-01'
       AND placed_at <= '2026-01-31 23:59:59'`,
    [tenantId, `{${organizationId}}`]
  )
  writeOutput('Widget query result (revenue sum):', widgetQuery[0])

  const widgetCountQuery = await conn.execute(
    `SELECT COUNT(*) AS value
     FROM sales_orders
     WHERE tenant_id = ?
       AND organization_id = ANY(?::uuid[])
       AND deleted_at IS NULL
       AND placed_at >= '2026-01-01'
       AND placed_at <= '2026-01-31 23:59:59'`,
    [tenantId, `{${organizationId}}`]
  )
  writeOutput('Widget query result (order count):', widgetCountQuery[0])
}
