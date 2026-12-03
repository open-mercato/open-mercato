import { classifyQuoteViewer, isBotUserAgent } from '../quoteViewClassifier'

const BOTS: Array<[string, string]> = [
  ['Googlebot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'],
  ['bingbot', 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)'],
  ['Slackbot-LinkExpanding', 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)'],
  ['Twitterbot', 'Twitterbot/1.0'],
  [
    'HeadlessChrome',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36',
  ],
  ['curl', 'curl/8.4.0'],
  ['wget', 'Wget/1.21.4'],
  ['python-requests', 'python-requests/2.31.0'],
  ['Microsoft Safe Links', 'Mozilla/5.0 SafeLinks'],
  ['standalone bot token', 'Some Bot 1.0'],
]

const HUMANS: Array<[string, string]> = [
  [
    'CUBOT phone',
    'Mozilla/5.0 (Linux; Android 12; CUBOT KINGKONG 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36',
  ],
  [
    'desktop Chrome',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  ],
  ['desktop Firefox', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:133.0) Gecko/20100101 Firefox/133.0'],
  [
    'desktop Safari',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  ],
]

describe('quote view visitor classification', () => {
  test.each(BOTS)('%s is a bot', (_label, userAgent) => {
    expect(isBotUserAgent(userAgent)).toBe(true)
    expect(classifyQuoteViewer({ userAgent, isOwn: false })).toBe('bot')
  })

  test.each(HUMANS)('%s is human', (_label, userAgent) => {
    expect(isBotUserAgent(userAgent)).toBe(false)
    expect(classifyQuoteViewer({ userAgent, isOwn: false })).toBe('human')
  })

  test('an empty or missing user agent is a bot', () => {
    expect(isBotUserAgent('')).toBe(true)
    expect(isBotUserAgent('   ')).toBe(true)
    expect(isBotUserAgent(null)).toBe(true)
  })

  test('the webdriver flag marks a human user agent as a bot', () => {
    expect(classifyQuoteViewer({ userAgent: HUMANS[1][1], webdriver: true, isOwn: false })).toBe('bot')
  })

  test('own staff wins over every other signal', () => {
    expect(classifyQuoteViewer({ userAgent: '', webdriver: true, isOwn: true })).toBe('own')
  })
})
