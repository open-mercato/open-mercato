import type { ModuleInfo } from '@open-mercato/shared/modules/registry'
import metadata from '../index'

// Outbound send (lib/send-as-user.ts) and inbound ingest
// (commands/ingest-inbound-message.ts) both execute `messages.messages.compose`.
// Without `messages` in `requires`, an app that omits the messages module passes
// `yarn generate` and only fails at runtime with
// "Command handler not registered for id messages.messages.compose".
it('declares the messages module as a hard dependency of the Communications Hub', () => {
  const info: ModuleInfo = metadata
  expect(info.requires ?? []).toContain('messages')
})
