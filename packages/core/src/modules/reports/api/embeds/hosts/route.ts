import { NextResponse } from 'next/server'
import { listEmbedHosts } from '../../../lib/embed-hosts-registry'
import { reportsTag, reportsErrorSchema } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

export async function GET() {
  const hosts = await listEmbedHosts()
  return NextResponse.json({ items: hosts })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Declared record-page embed hosts',
  methods: {
    GET: {
      summary: 'List record pages that can host report / dashboard embeds',
      description:
        'Hosts are declared by modules in their `extension-points.ts` (`reportEmbedHosts`) and collected by the generator. Each item carries the canonical spot id, aliases, host entity, supported placements (injection spot per placement), bindable record fields and the sample-record endpoints the configurator preview uses.',
      tags: [reportsTag],
      responses: [{ status: 200, description: '`{ items: EmbedHostSpot[] }`' }],
      errors: [{ status: 401, description: 'Authentication required', schema: reportsErrorSchema }],
    },
  },
}
