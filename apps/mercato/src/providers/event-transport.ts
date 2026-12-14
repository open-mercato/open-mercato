import type { EventTransportRegistration } from '@open-mercato/events/transport'

// Browser event transport providers registered by the consuming application.
// Registration is static and side-effect free so bundlers and standalone server
// traces include only explicitly registered packages.
//
// Leave OM_BROWSER_EVENT_TRANSPORT unset to use the stock PostgreSQL LISTEN/NOTIFY
// bridge (`om_event_bridge`) for both browser and private events, or register a
// browser-lane transport package here and select it with OM_BROWSER_EVENT_TRANSPORT.
// Private cross-process coordination (`crossProcessBroadcast`, such as the
// Documents collaboration sidecar) always remains on PostgreSQL.
//
// Run `yarn generate` after editing this file.
export const eventTransportProviders: ReadonlyArray<EventTransportRegistration> = []
