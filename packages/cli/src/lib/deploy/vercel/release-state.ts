import type { Client } from 'pg'
import { hasIncompleteInitialization } from '../../init-existing-database'

export async function inspectReleaseDatabase(client: Client) {
  const result = await client.query<{ users: string | null; tenants: string | null; organizations: string | null; pending: boolean; occupied: boolean }>(`
    SELECT to_regclass('public.users')::text AS users, to_regclass('public.tenants')::text AS tenants,
      to_regclass('public.organizations')::text AS organizations,
      to_regnamespace('open_mercato_vercel_pending_init') IS NOT NULL AS pending, EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
            AND d.objid = c.oid AND d.deptype = 'e')
      ) AS occupied`)
  const state = result.rows[0]
  if (!state || state.pending || (state.occupied && !(state.users && state.tenants && state.organizations))) throw new Error()
  const existing = Boolean(state.users && (await client.query('SELECT 1 FROM public.users LIMIT 1')).rowCount)
  if (existing && await hasIncompleteInitialization(client)) throw new Error()
  return { existing, occupied: state.occupied }
}
