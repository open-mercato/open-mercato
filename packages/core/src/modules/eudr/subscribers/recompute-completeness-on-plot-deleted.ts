import { refreshPlotSubmissions } from '../lib/plot-completeness'

export const metadata = {
  event: 'eudr.plot.deleted',
  persistent: true,
  id: 'eudr:plot-deleted-completeness',
}

export default refreshPlotSubmissions
