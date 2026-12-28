import {
  AI_ACTION_DEFINITIONS,
  AI_CARD_ACTIONS_BY_TYPE,
  AI_TIMELINE_ACTIONS_BY_TYPE,
  resolveAiActions,
} from '../aiActionCatalog'

describe('aiActionCatalog', () => {
  it('leaves only the Reply placeholder on email timeline rows', () => {
    expect(AI_TIMELINE_ACTIONS_BY_TYPE.email).toEqual(['reply'])
    expect(resolveAiActions('email', AI_TIMELINE_ACTIONS_BY_TYPE).map((action) => action.key)).toEqual(['reply'])
  })

  it('keeps the timeline actions of the other activity types', () => {
    expect(AI_TIMELINE_ACTIONS_BY_TYPE.call).toEqual(['summarize', 'replay', 'transcription', 'actionItems'])
    expect(AI_TIMELINE_ACTIONS_BY_TYPE.meeting).toEqual(['summarize', 'replay', 'actionItems', 'leadScore'])
    expect(AI_TIMELINE_ACTIONS_BY_TYPE.note).toEqual(['expand', 'bulletize', 'translate'])
  })

  it('keeps the summarize, showEmail and sentiment definitions in the catalog', () => {
    expect(AI_ACTION_DEFINITIONS.summarize.i18nKey).toBe('customers.ai.actions.summarize')
    expect(AI_ACTION_DEFINITIONS.showEmail.i18nKey).toBe('customers.ai.actions.showEmail')
    expect(AI_ACTION_DEFINITIONS.sentiment.i18nKey).toBe('customers.ai.actions.sentiment')
  })

  it('does not change the card layout actions', () => {
    expect(AI_CARD_ACTIONS_BY_TYPE).toEqual({
      call: ['ai', 'summarize', 'replay', 'transcription', 'actionItems'],
      email: ['ai', 'summarize', 'showEmail', 'reply', 'sentiment'],
      meeting: ['ai', 'summarize', 'notes', 'attendees'],
      note: ['ai', 'summarize'],
    })
  })
})
