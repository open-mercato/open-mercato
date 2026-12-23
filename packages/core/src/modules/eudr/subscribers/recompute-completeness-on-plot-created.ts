import { refreshPlotSubmissions } from '../lib/plot-completeness'

export const metadata = {
  event: 'eudr.plot.created',
  persistent: true,
  id: 'eudr:plot-created-completeness',
}

export default refreshPlotSubmissions
