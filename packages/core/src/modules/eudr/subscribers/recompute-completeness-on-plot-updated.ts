import { refreshPlotSubmissions } from '../lib/plot-completeness'

export const metadata = {
  event: 'eudr.plot.updated',
  persistent: true,
  id: 'eudr:plot-updated-completeness',
}

export default refreshPlotSubmissions
