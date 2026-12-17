import { reportEmbedHosts as customersHosts } from '../../../customers/extension-points'
import { reportEmbedHosts as salesHosts } from '../../../sales/extension-points'
import { reportEmbedHosts as catalogHosts } from '../../../catalog/extension-points'
import { buildEmbedHostList } from '../../lib/embed-spots'

/** The host declarations shipped by core modules, as the generator would collect them. */
export const coreEmbedHostDeclarations = [...customersHosts, ...salesHosts, ...catalogHosts]

export const coreEmbedHosts = buildEmbedHostList(coreEmbedHostDeclarations)
