import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountConfig } from './config.js'

// --- Mocks (vi.hoisted ensures availability in vi.mock factory) ---
const { mockClient, mockRelease, imapErrorListeners } = vi.hoisted(() => {
  const mockRelease = vi.fn()
  const imapErrorListeners: Array<(error: Error) => void> = []
  const mockClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    authenticated: true as boolean | string,
    byeReason: undefined as string | undefined,
    on: vi.fn((event: string, listener: (error: Error) => void) => {
      if (event === 'error') imapErrorListeners.push(listener)
      return mockClient
    }),
    getMailboxLock: vi.fn().mockResolvedValue({ release: mockRelease }),
    capabilities: new Map<string, boolean | number>(),
    enabled: new Set<string>(),
    mailbox: { uidNext: 2 },
    search: vi.fn().mockResolvedValue([1]),
    fetch: vi.fn(),
    fetchAll: vi.fn(),
    fetchOne: vi.fn(),
    messageFlagsAdd: vi.fn().mockResolvedValue(undefined),
    messageFlagsRemove: vi.fn().mockResolvedValue(undefined),
    messageMove: vi.fn().mockResolvedValue(undefined),
    messageDelete: vi.fn().mockResolvedValue(undefined),
    list: vi.fn(),
    status: vi.fn(),
    append: vi.fn().mockResolvedValue({ destination: 'Sent', uid: 1 })
  }
  return { mockClient, mockRelease, imapErrorListeners }
})

vi.mock('imapflow', () => ({
  // biome-ignore lint/complexity/useArrowFunction: must use function keyword for `new` constructor mock
  ImapFlow: vi.fn(function () {
    return mockClient
  })
}))

vi.mock('mailparser', () => ({
  simpleParser: vi.fn()
}))

vi.mock('./html-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./html-utils.js')>()),
  htmlToCleanText: vi.fn((html: string) => `cleaned: ${html}`)
}))

vi.mock('./oauth2.js', () => ({
  ensureValidToken: vi.fn().mockResolvedValue('mock-access-token')
}))

import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { runAsNamespace } from '../../tenant.js'
import {
  appendToFolder,
  clearDraftsFolderCache,
  clearSentFolderCache,
  getAttachment,
  getFolderStatus,
  listFolders,
  modifyFlags,
  moveEmails,
  readEmail,
  resolveDraftsFolder,
  resolveSentFolder,
  searchEmails,
  trashEmails
} from './imap-client.js'
import { ensureValidToken } from './oauth2.js'

const mockSimpleParser = vi.mocked(simpleParser)

const account: AccountConfig = {
  id: 'test_gmail_com',
  email: 'test@gmail.com',
  password: 'testpass',
  imap: { host: 'imap.gmail.com', port: 993, secure: true },
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true }
}

const boundedSearchOptions = { uid: true }
const boundedSearchCriteria = (criteria: Record<string, unknown>) => ({ ...criteria, uid: '1:1' })

/** Create async iterable from array (for ImapFlow.fetch) */
function _toAsyncIterable<T>(items: T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          if (i < items.length) return { value: items[i++]!, done: false }
          return { value: undefined as any, done: true }
        }
      }
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  imapErrorListeners.length = 0
  clearSentFolderCache()
  mockClient.authenticated = true
  mockClient.byeReason = undefined
  mockClient.connect.mockResolvedValue(undefined)
  mockClient.logout.mockResolvedValue(undefined)
  mockClient.getMailboxLock.mockResolvedValue({ release: mockRelease })
  mockClient.capabilities = new Map()
  mockClient.enabled = new Set()
  mockClient.mailbox.uidNext = 2
  mockClient.search.mockResolvedValue([1])
  mockClient.messageFlagsAdd.mockResolvedValue(undefined)
  mockClient.messageFlagsRemove.mockResolvedValue(undefined)
  mockClient.messageMove.mockResolvedValue(undefined)
  mockClient.messageDelete.mockResolvedValue(undefined)
  mockClient.status.mockResolvedValue({ path: 'INBOX', messages: 10_025, unseen: 17, uidNext: 10_026 })
})

// ============================================================================
// searchEmails
// ============================================================================

describe('searchEmails', () => {
  it('searches with default UNSEEN criteria', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'Preview text here' } as any)
    const msgs = [
      {
        uid: 1,
        flags: new Set(['\\Seen']),
        envelope: {
          messageId: '<msg1@test>',
          subject: 'Hello',
          from: [{ name: 'Sender', address: 'sender@test.com' }],
          to: [{ address: 'test@gmail.com' }],
          date: new Date('2025-01-01')
        },
        source: Buffer.from('Preview text here')
      }
    ]
    mockClient.fetchAll.mockResolvedValue(msgs)

    const results = await searchEmails([account], 'UNSEEN', 'INBOX', 20)

    expect(results).toHaveLength(1)
    expect(results[0]!.uid).toBe(1)
    expect(results[0]!.subject).toBe('Hello')
    expect(results[0]!.from).toContain('sender@test.com')
    expect(results[0]!.account_email).toBe('test@gmail.com')
    expect(results[0]!.snippet).toBe('Preview text here')
    expect(mockRelease).toHaveBeenCalled()
  })

  it('respects the limit parameter', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    const msgs = Array.from({ length: 5 }, (_, i) => ({
      uid: i + 1,
      flags: new Set(),
      envelope: {
        messageId: `<msg${i + 1}@test>`,
        subject: `Email ${i + 1}`,
        from: [{ name: '', address: 'sender@test.com' }],
        to: [{ address: 'test@gmail.com' }],
        date: new Date()
      },
      source: Buffer.from('text')
    }))
    mockClient.mailbox.uidNext = msgs[msgs.length - 1]!.uid + 1
    mockClient.search.mockResolvedValue([1, 2, 3, 4, 5])
    mockClient.fetchAll.mockResolvedValue(msgs.slice(2))

    const results = await searchEmails([account], 'ALL', 'INBOX', 3)

    expect(results).toHaveLength(3)
  })

  it('searches across multiple accounts', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    const account2: AccountConfig = {
      ...account,
      id: 'user2_gmail_com',
      email: 'user2@gmail.com'
    }
    const msg = {
      uid: 1,
      flags: new Set(),
      envelope: {
        subject: 'Test',
        from: [{ address: 'x@test.com' }],
        to: [{ address: 'y@test.com' }],
        date: new Date()
      },
      source: Buffer.from('text')
    }
    mockClient.fetchAll.mockResolvedValue([msg])

    const results = await searchEmails([account, account2], 'ALL', 'INBOX', 10)

    // Should have results from both accounts
    expect(results).toHaveLength(2)
    expect(results[0]!.account_email).toBe('test@gmail.com')
    expect(results[1]!.account_email).toBe('user2@gmail.com')
  })

  it('returns the healthy mailboxes when another mailbox is unavailable', async () => {
    // Multi-mailbox read: one IMAP server being down must not cost the caller the
    // messages that the other mailboxes did return.
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    const account2: AccountConfig = { ...account, id: 'user2_gmail_com', email: 'user2@gmail.com' }
    const msg = {
      uid: 1,
      flags: new Set(),
      envelope: {
        subject: 'Test',
        from: [{ address: 'x@test.com' }],
        to: [{ address: 'y@test.com' }],
        date: new Date()
      },
      source: Buffer.from('text')
    }
    mockClient.fetchAll.mockResolvedValue([msg])

    let connectCalls = 0
    mockClient.connect.mockImplementation(async () => {
      connectCalls += 1
      if (connectCalls > 1) throw new Error('Connection refused')
    })

    const results = await searchEmails([account, account2], 'ALL', 'INBOX', 10)

    expect(results).toHaveLength(1)
    expect(results[0]!.account_email).toBe('test@gmail.com')
    expect(results.unavailableAccounts).toEqual([
      {
        account_id: 'user2_gmail_com',
        account_email: 'user2@gmail.com',
        code: 'IMAP_SEARCH_FAILED',
        reason: 'Unable to search this account: Connection refused'
      }
    ])
  })

  it('reports every unavailable mailbox, not just the first', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    const account2: AccountConfig = { ...account, id: 'user2_gmail_com', email: 'user2@gmail.com' }
    const account3: AccountConfig = { ...account, id: 'user3_gmail_com', email: 'user3@gmail.com' }
    mockClient.fetchAll.mockResolvedValue([
      {
        uid: 1,
        flags: new Set(),
        envelope: { subject: 'Test', date: new Date() },
        source: Buffer.from('text')
      }
    ])

    let connectCalls = 0
    mockClient.connect.mockImplementation(async () => {
      connectCalls += 1
      if (connectCalls > 1) throw new Error('Connection refused')
    })

    const results = await searchEmails([account, account2, account3], 'ALL', 'INBOX', 10)

    expect(results).toHaveLength(1)
    expect(results.unavailableAccounts?.map((item) => item.account_email)).toEqual([
      'user2@gmail.com',
      'user3@gmail.com'
    ])
  })

  it('reports an unavailable account without returning a sentinel email', async () => {
    mockClient.connect.mockRejectedValue(new Error('Connection refused'))

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results).toHaveLength(0)
    expect(results[0]).toBeUndefined()
    expect(results.unavailableAccounts).toEqual([
      {
        account_id: account.id,
        account_email: account.email,
        code: 'IMAP_SEARCH_FAILED',
        reason: 'Unable to search this account: Connection refused'
      }
    ])
  })

  it('handles empty search results', async () => {
    mockClient.search.mockResolvedValue([])
    mockClient.fetchAll.mockResolvedValue([])

    const results = await searchEmails([account], 'UNSEEN', 'INBOX', 20)

    expect(results).toHaveLength(0)
  })

  it('reports a false UID SEARCH response instead of silently returning no results', async () => {
    mockClient.search.mockResolvedValue(false)

    const results = await searchEmails([account], 'ALL', 'INBOX', 20)

    expect(results).toHaveLength(0)
    expect(results.unavailableAccounts).toEqual([
      {
        account_id: account.id,
        account_email: account.email,
        code: 'IMAP_SEARCH_FAILED',
        reason: 'Unable to search this account: IMAP UID SEARCH returned no result'
      }
    ])
  })

  it('reports an invalid mailbox uidNext instead of scanning an unbounded range', async () => {
    mockClient.mailbox.uidNext = 0

    const results = await searchEmails([account], 'ALL', 'INBOX', 20)

    expect(results).toHaveLength(0)
    expect(results.unavailableAccounts?.[0]?.reason).toContain('invalid uidNext')
  })

  it('uses source for snippet extraction', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'Body content here' } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([
      {
        uid: 1,
        flags: new Set(),
        envelope: { subject: 'Test Subject' },
        source: Buffer.from('Body content here')
      }
    ])

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results).toHaveLength(1)
    expect(results[0]!.snippet).toBe('Body content here')
  })

  it('handles missing envelope fields gracefully', async () => {
    mockSimpleParser.mockResolvedValue({ text: '' } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([
      {
        uid: 1,
        flags: new Set(),
        envelope: {},
        source: null
      }
    ])

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results).toHaveLength(1)
    expect(results[0]!.subject).toBe('(No subject)')
    expect(results[0]!.from).toBe('')
    expect(results[0]!.snippet).toBe('')
  })

  it('covers fallbacks in searchEmails summaries', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValueOnce([
      {
        uid: 1,
        envelope: {
          subject: null,
          from: [{ name: 'A', address: 'a@t.com' }],
          to: null,
          date: null
        },
        flags: null // trigger line 400
      }
    ])
    const res = await searchEmails([account], 'ALL', 'INBOX', 1)
    expect(res[0].subject).toBe('(No subject)')
    expect(res[0].from).toBe('A <a@t.com>')
    expect(res[0].to).toBe('')
    expect(res[0].date).toBe('')
    expect(res[0].flags).toEqual([])
  })

  it('handles non-Error objects in searchEmails catch block', async () => {
    mockClient.getMailboxLock.mockRejectedValueOnce('string error')
    const res = await searchEmails([account], 'ALL', 'INBOX', 1)
    expect(res).toHaveLength(0)
    expect(res.unavailableAccounts?.[0]).toMatchObject({
      code: 'IMAP_SEARCH_FAILED',
      reason: 'Unable to search this account: string error'
    })
  })

  it('stringifies circular diagnostics when formatting an unavailable account', async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    mockClient.getMailboxLock.mockRejectedValueOnce(circular)

    const res = await searchEmails([account], 'ALL', 'INBOX', 1)

    expect(res).toHaveLength(0)
    expect(res.unavailableAccounts?.[0]?.reason).toBe('Unable to search this account: [object Object]')
  })

  it('keeps generic diagnostics while removing URLs from unavailable account reason', async () => {
    mockClient.getMailboxLock.mockRejectedValueOnce(
      new Error('IMAP failed at https://imap.example.test/session with code DEVICE-CODE-123')
    )

    const res = await searchEmails([account], 'ALL', 'INBOX', 1)

    expect(res).toHaveLength(0)
    expect(res.unavailableAccounts?.[0]?.reason).toContain('IMAP failed')
    expect(res.unavailableAccounts?.[0]?.reason).not.toContain('https://imap.example.test/session')
    expect(res.unavailableAccounts?.[0]?.reason).not.toContain('DEVICE-CODE-123')
  })

  it('reports an unavailable OAuth account without returning a sentinel email', async () => {
    const oauth2Account: AccountConfig = {
      id: 'read_only_outlook_com',
      email: 'read-only@outlook.com',
      password: '',
      authType: 'oauth2',
      imap: { host: 'outlook.office365.com', port: 993, secure: true },
      smtp: { host: 'smtp.office365.com', port: 587, secure: false },
      oauth2: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        clientId: 'client-id'
      }
    }
    const authError = Object.assign(new Error('Outlook sign-in in progress. Visit https://example.test/code'), {
      code: 'OAUTH_AUTH_REQUIRED'
    })
    vi.mocked(ensureValidToken).mockRejectedValueOnce(authError)

    const results = await searchEmails([oauth2Account], 'ALL', 'INBOX', 10)
    const unavailableAccounts = (results as any).unavailableAccounts

    expect(results).toHaveLength(0)
    expect(results[0]).toBeUndefined()
    expect(unavailableAccounts).toHaveLength(1)
    expect(unavailableAccounts[0]).toMatchObject({
      account_id: 'read_only_outlook_com',
      account_email: 'read-only@outlook.com',
      code: 'OAUTH_AUTH_REQUIRED'
    })
    expect(unavailableAccounts[0].reason).not.toContain('https://')
    expect(ensureValidToken).toHaveBeenCalledWith(oauth2Account, { allowInteractive: false })
  })

  it('handles missing from name in search summaries', async () => {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValueOnce([
      {
        uid: 1,
        envelope: { from: [{ address: 'no-name@test.com' }] }
      }
    ])
    const res = await searchEmails([account], 'ALL', 'INBOX', 1)
    expect(res[0].from).toBe('<no-name@test.com>')
  })

  it.each([
    ['valid Date', new Date('2026-12-18T22:12:18.000Z'), '2026-12-18T22:12:18.000Z'],
    ['invalid Date', new Date('invalid'), ''],
    ['raw string', 'Fri, 18 Dec 2026 23:12:18 +0100', 'Fri, 18 Dec 2026 23:12:18 +0100'],
    ['empty string', '', ''],
    ['undefined', undefined, '']
  ] as const)('formats %s envelope dates in search summaries', async (_label, envelopeDate, expected) => {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValueOnce([
      {
        uid: 1,
        envelope: { date: envelopeDate }
      }
    ])
    const res = await searchEmails([account], 'ALL', 'INBOX', 1)
    expect(res[0]!.date).toBe(expected)
  })
})

// ============================================================================
// readEmail
// ============================================================================

describe('readEmail', () => {
  it('reads email by UID and returns detail', async () => {
    mockClient.fetchOne.mockResolvedValue({
      uid: 42,
      flags: new Set(['\\Seen']),
      source: Buffer.from('raw email source')
    })
    mockSimpleParser.mockResolvedValue({
      messageId: '<msg42@test>',
      inReplyTo: '<parent@test>',
      references: '<ref1@test> <ref2@test>',
      subject: 'Test Subject',
      from: { text: 'Sender <sender@test.com>' },
      to: { text: 'test@gmail.com' },
      cc: undefined,
      bcc: undefined,
      date: new Date('2025-06-01'),
      text: 'Plain text body',
      html: null,
      attachments: [{ filename: 'doc.pdf', contentType: 'application/pdf', size: 1024 }]
    } as any)

    const result = await readEmail(account, 42, 'INBOX')

    expect(result.uid).toBe(42)
    expect(result.subject).toBe('Test Subject')
    expect(result.message_id).toBe('<msg42@test>')
    expect(result.body_text).toBe('Plain text body')
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]!.filename).toBe('doc.pdf')
    expect(mockRelease).toHaveBeenCalled()
  })

  it('falls back to html-to-text when no plain text', async () => {
    mockClient.fetchOne.mockResolvedValue({
      uid: 1,
      flags: new Set(),
      source: Buffer.from('raw')
    })
    mockSimpleParser.mockResolvedValue({
      subject: 'HTML Email',
      from: { text: 'x@test.com' },
      to: { text: 'y@test.com' },
      date: new Date(),
      text: null,
      html: '<p>Hello World</p>',
      attachments: []
    } as any)

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.body_text).toBe('cleaned: <p>Hello World</p>')
  })

  it('shows (Empty body) when no text or html', async () => {
    mockClient.fetchOne.mockResolvedValue({
      uid: 1,
      flags: new Set(),
      source: Buffer.from('raw')
    })
    mockSimpleParser.mockResolvedValue({
      subject: 'Empty',
      from: { text: 'x@test.com' },
      to: { text: 'y@test.com' },
      date: new Date(),
      text: null,
      html: null,
      attachments: []
    } as any)

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.body_text).toBe('(Empty body)')
  })

  it('throws EmailMCPError when email not found', async () => {
    mockClient.fetchOne.mockResolvedValue(false)

    await expect(readEmail(account, 999, 'INBOX')).rejects.toThrow('Email UID 999 not found')
  })

  it('throws when fetchOne returns object without source', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: null })

    await expect(readEmail(account, 1, 'INBOX')).rejects.toThrow('not found')
  })

  it('handles various address formats in formatAddress', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })

    // Test AddressObject[] and AddressObject with value array
    mockSimpleParser.mockResolvedValueOnce({
      from: [{ text: 'A <a@t.com>' }, { value: [{ address: 'b@t.com' }] }],
      to: { value: [{ name: 'C', address: 'c@t.com' }] },
      date: new Date(),
      text: 't'
    } as any)
    let res = await readEmail(account, 1, 'INBOX')
    expect(res.from).toBe('A <a@t.com>, b@t.com')
    expect(res.to).toBe('C <c@t.com>')

    // Test string and null/undefined
    mockSimpleParser.mockResolvedValueOnce({
      from: 'direct@string.com',
      to: null,
      cc: undefined,
      date: new Date(),
      text: 't'
    } as any)
    res = await readEmail(account, 1, 'INBOX')
    expect(res.from).toBe('direct@string.com')
    expect(res.to).toBe('')
    expect(res.cc).toBe('')
  })

  it('handles missing attachment info in readEmail', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })
    mockSimpleParser.mockResolvedValueOnce({
      attachments: [{ contentType: 'image/png' }], // missing filename and size
      date: new Date(),
      text: 't'
    } as any)
    const res = await readEmail(account, 1, 'INBOX')
    expect(res.attachments[0].filename).toBe('unnamed')
    expect(res.attachments[0].size).toBe(0)
    expect(res.attachments[0].content_type).toBe('image/png')
  })

  it('covers remaining fallbacks in readEmail', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })
    mockSimpleParser.mockResolvedValueOnce({
      attachments: [{}], // missing everything
      date: null, // missing date
      text: 't'
    } as any)
    const res = await readEmail(account, 1, 'INBOX')
    expect(res.date).toBe('')
    expect(res.attachments[0].content_type).toBe('application/octet-stream')
  })

  it('handles non-array references in readEmail', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })
    mockSimpleParser.mockResolvedValueOnce({
      references: 'single-ref',
      date: new Date(),
      text: 't'
    } as any)
    const res = await readEmail(account, 1, 'INBOX')
    expect(res.references).toBe('single-ref')
  })

  it('handles missing references in readEmail', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })
    mockSimpleParser.mockResolvedValueOnce({
      references: null,
      date: new Date(),
      text: 't'
    } as any)
    const res = await readEmail(account, 1, 'INBOX')
    expect(res.references).toBeNull()
  })
})

// ============================================================================
// modifyFlags
// ============================================================================

describe('modifyFlags', () => {
  it('adds flags to emails', async () => {
    const result = await modifyFlags(account, [1, 2, 3], 'INBOX', ['\\Seen'], 'add')

    expect(mockClient.messageFlagsAdd).toHaveBeenCalledWith({ uid: '1,2,3' }, ['\\Seen'])
    expect(result.success).toBe(true)
    expect(result.modified).toBe(3)
  })

  it('removes flags from emails', async () => {
    const result = await modifyFlags(account, [5], 'INBOX', ['\\Flagged'], 'remove')

    expect(mockClient.messageFlagsRemove).toHaveBeenCalledWith({ uid: '5' }, ['\\Flagged'])
    expect(result.success).toBe(true)
    expect(result.modified).toBe(1)
  })

  it.each([
    ['add', 'messageFlagsAdd'],
    ['remove', 'messageFlagsRemove']
  ] as const)('fails when the server rejects the flag %s', async (action, method) => {
    mockClient[method].mockResolvedValue(false)

    await expect(modifyFlags(account, [5], 'INBOX', ['\\Seen'], action)).rejects.toMatchObject({
      code: 'FLAG_UPDATE_FAILED'
    })
    expect(mockRelease).toHaveBeenCalled()
  })

  it('always releases the mailbox lock', async () => {
    mockClient.messageFlagsAdd.mockRejectedValue(new Error('fail'))

    await expect(modifyFlags(account, [1], 'INBOX', ['\\Seen'], 'add')).rejects.toThrow()

    expect(mockRelease).toHaveBeenCalled()
  })
})

// ============================================================================
// moveEmails
// ============================================================================

describe('moveEmails', () => {
  it('moves emails to destination folder', async () => {
    const result = await moveEmails(account, [1, 2], 'INBOX', 'Archive')

    expect(mockClient.messageMove).toHaveBeenCalledWith({ uid: '1,2' }, 'Archive')
    expect(result.success).toBe(true)
    expect(result.moved).toBe(2)
  })

  it('fails when the server rejects the move instead of reporting it moved', async () => {
    // imapflow resolves false (it does not throw) when the server answers NO.
    mockClient.messageMove.mockResolvedValue(false)

    await expect(moveEmails(account, [1], 'INBOX', 'Missing')).rejects.toMatchObject({ code: 'MOVE_FAILED' })
    expect(mockRelease).toHaveBeenCalled()
  })
})

// ============================================================================
// trashEmails
// ============================================================================

describe('trashEmails', () => {
  const mailbox = (path: string, flags: string[] = [], specialUse?: string) => ({
    name: path,
    path,
    flags: new Set(flags),
    delimiter: '/',
    ...(specialUse ? { specialUse } : {})
  })

  it('moves the messages to the folder flagged \\Trash and never expunges', async () => {
    mockClient.list.mockResolvedValue([mailbox('INBOX'), mailbox('Papierkorb', ['\\HasNoChildren', '\\Trash'])])

    const result = await trashEmails(account, [3, 4], 'INBOX')

    expect(mockClient.messageMove).toHaveBeenCalledWith({ uid: '3,4' }, 'Papierkorb')
    expect(mockClient.messageDelete).not.toHaveBeenCalled()
    expect(result).toEqual({ success: true, trashed: 2, trash_folder: 'Papierkorb' })
  })

  it('finds the Trash folder by its special-use attribute', async () => {
    mockClient.list.mockResolvedValue([mailbox('INBOX'), mailbox('[Gmail]/Bin', [], '\\Trash')])

    const result = await trashEmails(account, [5], 'INBOX')

    expect(result.trash_folder).toBe('[Gmail]/Bin')
  })

  it('falls back to a conventional Trash name when no folder is flagged', async () => {
    mockClient.list.mockResolvedValue([mailbox('INBOX'), mailbox('Deleted Items')])

    const result = await trashEmails(account, [5], 'INBOX')

    expect(mockClient.messageMove).toHaveBeenCalledWith({ uid: '5' }, 'Deleted Items')
    expect(result.trash_folder).toBe('Deleted Items')
  })

  it('refuses rather than deleting when the account has no Trash folder', async () => {
    mockClient.list.mockResolvedValue([mailbox('INBOX'), mailbox('Archive')])

    await expect(trashEmails(account, [5], 'INBOX')).rejects.toMatchObject({ code: 'TRASH_FOLDER_NOT_FOUND' })
    expect(mockClient.messageMove).not.toHaveBeenCalled()
    expect(mockClient.messageDelete).not.toHaveBeenCalled()
  })

  it('refuses messages that are already in Trash instead of deleting them for good', async () => {
    mockClient.list.mockResolvedValue([mailbox('INBOX'), mailbox('Trash', ['\\Trash'])])

    await expect(trashEmails(account, [5], 'Trash')).rejects.toMatchObject({ code: 'ALREADY_IN_TRASH' })
    expect(mockClient.messageMove).not.toHaveBeenCalled()
    expect(mockClient.messageDelete).not.toHaveBeenCalled()
  })

  it('fails when the server rejects the move to Trash', async () => {
    mockClient.list.mockResolvedValue([mailbox('Trash', ['\\Trash'])])
    mockClient.messageMove.mockResolvedValue(false)

    await expect(trashEmails(account, [5], 'INBOX')).rejects.toMatchObject({ code: 'MOVE_FAILED' })
    expect(mockRelease).toHaveBeenCalled()
  })
})

// ============================================================================
// listFolders
// ============================================================================

describe('listFolders', () => {
  it('lists mailbox folders', async () => {
    mockClient.list.mockResolvedValue([
      { name: 'INBOX', path: 'INBOX', flags: new Set(['\\HasNoChildren']), delimiter: '/' },
      { name: '[Gmail]', path: '[Gmail]', flags: new Set(['\\Noselect']), delimiter: '/' }
    ])

    const result = await listFolders(account)

    expect(result).toHaveLength(2)
    expect(result[0]!.name).toBe('INBOX')
    expect(result[0]!.path).toBe('INBOX')
    expect(result[0]!.flags).toContain('\\HasNoChildren')
  })

  it('handles missing flags and delimiter in list response', async () => {
    mockClient.list.mockResolvedValue([
      { name: 'Inbox', path: 'INBOX' } // missing flags and delimiter
    ])
    const folders = await listFolders(account)
    expect(folders[0].flags).toEqual([])
    expect(folders[0].delimiter).toBe('/')
  })
})

// ============================================================================
// getFolderStatus
// ============================================================================

describe('getFolderStatus', () => {
  it('requests targeted IMAP STATUS metadata for exactly one folder', async () => {
    const result = await getFolderStatus(account, 'INBOX')

    expect(mockClient.status).toHaveBeenCalledWith('INBOX', {
      messages: true,
      unseen: true,
      uidNext: true
    })
    expect(result).toEqual({ messages: 10_025, unseen: 17, uid_next: 10_026 })
  })

  it('rejects an incomplete IMAP STATUS response', async () => {
    mockClient.status.mockResolvedValue({ path: 'INBOX', messages: 10_025, uidNext: 10_026 })

    await expect(getFolderStatus(account, 'INBOX')).rejects.toThrow('IMAP STATUS returned incomplete metadata')
  })

  it('rejects negative IMAP STATUS counters', async () => {
    mockClient.status.mockResolvedValue({ path: 'INBOX', messages: -1, unseen: 0, uidNext: 1 })

    await expect(getFolderStatus(account, 'INBOX')).rejects.toThrow('IMAP STATUS returned incomplete metadata')
  })

  it('rejects UIDNEXT zero because IMAP UIDs start at one', async () => {
    mockClient.status.mockResolvedValue({ path: 'INBOX', messages: 0, unseen: 0, uidNext: 0 })

    await expect(getFolderStatus(account, 'INBOX')).rejects.toThrow('IMAP STATUS returned incomplete metadata')
  })

  it('rejects UIDNEXT values above the unsigned 32-bit range', async () => {
    mockClient.status.mockResolvedValue({ path: 'INBOX', messages: 0, unseen: 0, uidNext: 0x1_0000_0000 })

    await expect(getFolderStatus(account, 'INBOX')).rejects.toThrow('IMAP STATUS returned incomplete metadata')
  })

  it('rejects when client.status returns false', async () => {
    mockClient.status.mockResolvedValue(false)

    await expect(getFolderStatus(account, 'INBOX')).rejects.toThrow('IMAP STATUS returned incomplete metadata')
  })

  it('rejects when client.status returns undefined', async () => {
    mockClient.status.mockResolvedValue(undefined as unknown as false)

    await expect(getFolderStatus(account, 'INBOX')).rejects.toThrow('IMAP STATUS returned incomplete metadata')
  })
})

// ============================================================================
// getAttachment
// ============================================================================

describe('getAttachment', () => {
  it('returns attachment as base64', async () => {
    const content = Buffer.from('file content')
    mockClient.fetchOne.mockResolvedValue({
      uid: 10,
      source: Buffer.from('raw email')
    })
    mockSimpleParser.mockResolvedValue({
      attachments: [
        {
          filename: 'report.pdf',
          contentType: 'application/pdf',
          size: 12345,
          content,
          contentId: 'cid123'
        }
      ]
    } as any)

    const result = await getAttachment(account, 10, 'INBOX', 'report.pdf')

    expect(result.filename).toBe('report.pdf')
    expect(result.content_type).toBe('application/pdf')
    expect(result.size).toBe(12345)
    expect(result.content_base64).toBe(content.toString('base64'))
  })

  it('matches attachment filename case-insensitively', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('raw') })
    mockSimpleParser.mockResolvedValue({
      attachments: [{ filename: 'Report.PDF', contentType: 'application/pdf', size: 100, content: Buffer.from('x') }]
    } as any)

    const result = await getAttachment(account, 1, 'INBOX', 'report.pdf')

    expect(result.filename).toBe('Report.PDF')
  })

  it('throws when email not found', async () => {
    mockClient.fetchOne.mockResolvedValue(false)

    await expect(getAttachment(account, 999, 'INBOX', 'file.txt')).rejects.toThrow('not found')
  })

  it('throws when attachment not found', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('raw') })
    mockSimpleParser.mockResolvedValue({
      attachments: [{ filename: 'other.txt', contentType: 'text/plain', size: 10, content: Buffer.from('x') }]
    } as any)

    await expect(getAttachment(account, 1, 'INBOX', 'missing.pdf')).rejects.toThrow('not found')
  })

  it('handles missing filename and size in attachment metadata', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })
    mockSimpleParser.mockResolvedValue({
      attachments: [{ filename: '', contentType: 'text/plain', content: Buffer.from('hello') }]
    } as any)

    const result = await getAttachment(account, 1, 'INBOX', '')
    expect(result.filename).toBe('unnamed')
    expect(result.size).toBe(0)
    expect(result.content_type).toBe('text/plain')
  })

  it('covers remaining fallbacks in getAttachment', async () => {
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('x') })

    // Test contentType fallback
    mockSimpleParser.mockResolvedValueOnce({
      attachments: [{ filename: 'f', content: Buffer.from('c') }] // missing contentType and size
    } as any)
    const res = await getAttachment(account, 1, 'INBOX', 'f')
    expect(res.content_type).toBe('application/octet-stream')
    expect(res.size).toBe(0)

    // Test error message fallback when no attachments
    mockSimpleParser.mockResolvedValueOnce({
      attachments: null
    } as any)
    await expect(getAttachment(account, 1, 'INBOX', 'f')).rejects.toThrow('not found')
  })
})

// ============================================================================
// Connection lifecycle
// ============================================================================

describe('connection lifecycle', () => {
  it('always calls logout even on error', async () => {
    mockClient.fetchOne.mockRejectedValue(new Error('IMAP error'))

    await expect(readEmail(account, 1, 'INBOX')).rejects.toThrow()

    expect(mockClient.logout).toHaveBeenCalled()
  })

  it('survives a session that closes before login', async () => {
    mockClient.authenticated = false
    mockClient.byeReason = 'Too many connections'
    const late = Object.assign(new Error('Already logged out'), { authenticationFailed: true })
    mockClient.connect.mockImplementation(async () => {
      for (const listener of imapErrorListeners) listener(late)
      throw Object.assign(new Error('Unexpected close'), {
        code: 'ClosedAfterConnectTLS',
        reason: 'Too many connections'
      })
    })

    const results = await searchEmails([account], 'ALL', 'INBOX', 1)

    expect(imapErrorListeners.length).toBeGreaterThan(0)
    expect(mockClient.logout).not.toHaveBeenCalled()
    expect(mockClient.close).toHaveBeenCalled()
    expect(results).toHaveLength(0)
    expect(results.unavailableAccounts?.[0]?.reason).toContain('Too many connections')
    expect(results.unavailableAccounts?.[0]?.reason).not.toContain('Already logged out')
  })

  it('ignores logout errors', async () => {
    mockClient.logout.mockRejectedValue(new Error('logout failed'))
    mockClient.fetchOne.mockResolvedValue({ uid: 1, source: Buffer.from('raw') })
    mockSimpleParser.mockResolvedValue({
      subject: 'Test',
      from: { text: 'x@test.com' },
      to: { text: 'y@test.com' },
      date: new Date(),
      text: 'body',
      attachments: []
    } as any)

    // Should not throw despite logout error
    const result = await readEmail(account, 1, 'INBOX')

    expect(result.subject).toBe('Test')
  })
})

// ============================================================================
// extractSnippet edge cases (tested via searchEmails)
// ============================================================================

describe('extractSnippet edge cases', () => {
  function makeSearchMsg(source: Buffer | null = Buffer.from('raw')) {
    return {
      uid: 1,
      flags: new Set(),
      envelope: {
        messageId: '<msg@test>',
        subject: 'Test',
        from: [{ name: '', address: 'sender@test.com' }],
        to: [{ address: 'test@gmail.com' }],
        date: new Date('2025-01-01')
      },
      source
    }
  }

  it('uses HTML fallback when text is null but html exists', async () => {
    mockSimpleParser.mockResolvedValue({
      text: null,
      html: '<p>HTML content</p>'
    } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([makeSearchMsg()])

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results[0]!.snippet).toBe('HTML content')
  })

  it('truncates snippet with ... when text exceeds 200 chars', async () => {
    const longText = 'A'.repeat(250)
    mockSimpleParser.mockResolvedValue({ text: longText } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([makeSearchMsg()])

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results[0]!.snippet).toBe(`${'A'.repeat(200)}...`)
    expect(results[0]!.snippet.length).toBe(203)
  })

  it('returns empty string when simpleParser throws', async () => {
    mockSimpleParser.mockRejectedValue(new Error('parse error'))
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([makeSearchMsg()])

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results[0]!.snippet).toBe('')
  })

  it('returns empty string when text is empty after parsing', async () => {
    mockSimpleParser.mockResolvedValue({ text: null, html: null } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([makeSearchMsg()])

    const results = await searchEmails([account], 'ALL', 'INBOX', 10)

    expect(results[0]!.snippet).toBe('')
  })
})

// ============================================================================
// formatAddress edge cases (tested via readEmail)
// ============================================================================

describe('formatAddress edge cases', () => {
  function setupReadEmail(parsedOverrides: Record<string, any>) {
    mockClient.fetchOne.mockResolvedValue({
      uid: 1,
      flags: new Set(),
      source: Buffer.from('raw')
    })
    mockSimpleParser.mockResolvedValue({
      subject: 'Test',
      from: { text: 'default@test.com' },
      to: { text: 'to@test.com' },
      date: new Date('2025-01-01'),
      text: 'body',
      attachments: [],
      ...parsedOverrides
    } as any)
  }

  it('returns the string directly when addr is a string', async () => {
    setupReadEmail({ from: 'user@test.com' })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.from).toBe('user@test.com')
  })

  it('returns addr.text when present', async () => {
    setupReadEmail({ from: { text: 'John <john@test.com>' } })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.from).toBe('John <john@test.com>')
  })

  it('formats value array with name', async () => {
    setupReadEmail({
      from: { value: [{ name: 'John Doe', address: 'john@test.com' }] }
    })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.from).toBe('John Doe <john@test.com>')
  })

  it('formats value array without name', async () => {
    setupReadEmail({
      from: { value: [{ address: 'john@test.com' }] }
    })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.from).toBe('john@test.com')
  })

  it('formats value array with multiple entries', async () => {
    setupReadEmail({
      to: {
        value: [{ name: 'Alice', address: 'alice@test.com' }, { address: 'bob@test.com' }]
      }
    })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.to).toBe('Alice <alice@test.com>, bob@test.com')
  })

  it('returns empty string for null/undefined addr', async () => {
    setupReadEmail({ cc: null, bcc: undefined })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.cc).toBe('')
    expect(result.bcc).toBe('')
  })
  it('formats an array of AddressObjects', async () => {
    setupReadEmail({
      to: [{ text: 'Alice <alice@test.com>' }, { value: [{ name: 'Bob', address: 'bob@test.com' }] }]
    })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.to).toBe('Alice <alice@test.com>, Bob <bob@test.com>')
  })

  it('returns empty string for object with no text or value', async () => {
    setupReadEmail({ cc: {} })

    const result = await readEmail(account, 1, 'INBOX')

    expect(result.cc).toBe('')
  })
})

// ============================================================================
// buildSearchCriteria (tested via searchEmails)
// ============================================================================

describe('buildSearchCriteria', () => {
  function setupSearch() {
    mockSimpleParser.mockResolvedValue({ text: 'text' } as any)
    mockClient.search.mockResolvedValue([1])
    mockClient.fetchAll.mockResolvedValue([
      {
        uid: 1,
        flags: new Set(),
        envelope: {
          subject: 'Test',
          from: [{ address: 'x@test.com' }],
          to: [{ address: 'y@test.com' }],
          date: new Date()
        },
        source: Buffer.from('text')
      }
    ])
  }

  it('maps READ to { seen: true }', async () => {
    setupSearch()
    await searchEmails([account], 'READ', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ seen: true }), boundedSearchOptions)
  })

  it('maps SEEN to { seen: true }', async () => {
    setupSearch()
    await searchEmails([account], 'SEEN', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ seen: true }), boundedSearchOptions)
  })

  it('maps FLAGGED to { flagged: true }', async () => {
    setupSearch()
    await searchEmails([account], 'FLAGGED', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ flagged: true }), boundedSearchOptions)
  })

  it('maps STARRED to { flagged: true }', async () => {
    setupSearch()
    await searchEmails([account], 'STARRED', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ flagged: true }), boundedSearchOptions)
  })

  it('maps UNFLAGGED to { flagged: false }', async () => {
    setupSearch()
    await searchEmails([account], 'UNFLAGGED', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ flagged: false }), boundedSearchOptions)
  })

  it('maps UNSTARRED to { flagged: false }', async () => {
    setupSearch()
    await searchEmails([account], 'UNSTARRED', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ flagged: false }), boundedSearchOptions)
  })

  it('maps ALL to {}', async () => {
    setupSearch()
    await searchEmails([account], 'ALL', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({}), boundedSearchOptions)
  })

  it('maps * to {}', async () => {
    setupSearch()
    await searchEmails([account], '*', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({}), boundedSearchOptions)
  })

  it('maps SINCE date to { since: Date }', async () => {
    setupSearch()
    await searchEmails([account], 'SINCE 2024-01-01', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ since: new Date('2024-01-01') }),
      boundedSearchOptions
    )
  })

  it('maps FROM to { from: string }', async () => {
    setupSearch()
    await searchEmails([account], 'FROM user@test.com', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ from: 'user@test.com' }),
      boundedSearchOptions
    )
  })

  it('maps SUBJECT to { subject: string }', async () => {
    setupSearch()
    await searchEmails([account], 'SUBJECT hello', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({ subject: 'hello' }), boundedSearchOptions)
  })

  it('maps UNREAD SINCE to compound criteria', async () => {
    setupSearch()
    await searchEmails([account], 'UNREAD SINCE 2024-01-01', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ seen: false, since: new Date('2024-01-01') }),
      boundedSearchOptions
    )
  })

  it('maps UNREAD FROM to compound criteria', async () => {
    setupSearch()
    await searchEmails([account], 'UNREAD FROM user@test.com', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ seen: false, from: 'user@test.com' }),
      boundedSearchOptions
    )
  })

  it('falls back to subject search for plain text', async () => {
    setupSearch()
    await searchEmails([account], 'meeting notes', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ subject: 'meeting notes' }),
      boundedSearchOptions
    )
  })

  // Compound queries (issue #298)
  it('maps FROM x SINCE date to compound criteria', async () => {
    setupSearch()
    await searchEmails([account], 'FROM sshrien SINCE 2026-03-01', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ from: 'sshrien', since: new Date('2026-03-01') }),
      boundedSearchOptions
    )
  })

  it('maps FROM x SINCE date UNREAD to compound criteria', async () => {
    setupSearch()
    await searchEmails([account], 'FROM user@test.com SINCE 2024-01-01 UNREAD', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ from: 'user@test.com', since: new Date('2024-01-01'), seen: false }),
      boundedSearchOptions
    )
  })

  it('maps SINCE date BEFORE date to date range', async () => {
    setupSearch()
    await searchEmails([account], 'SINCE 2024-01-01 BEFORE 2024-02-01', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ since: new Date('2024-01-01'), before: new Date('2024-02-01') }),
      boundedSearchOptions
    )
  })

  it('maps FLAGGED FROM x to compound criteria', async () => {
    setupSearch()
    await searchEmails([account], 'FLAGGED FROM boss@company.com', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ flagged: true, from: 'boss@company.com' }),
      boundedSearchOptions
    )
  })

  it('maps TO x SINCE date to compound criteria', async () => {
    setupSearch()
    await searchEmails([account], 'TO team@company.com SINCE 2024-06-01', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ to: 'team@company.com', since: new Date('2024-06-01') }),
      boundedSearchOptions
    )
  })

  it('handles FROM with quoted value', async () => {
    setupSearch()
    await searchEmails([account], 'FROM "john@test.com"', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ from: 'john@test.com' }),
      boundedSearchOptions
    )
  })

  it('handles SUBJECT with remaining text in compound query', async () => {
    setupSearch()
    await searchEmails([account], 'UNREAD SUBJECT meeting agenda', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ seen: false, subject: 'meeting agenda' }),
      boundedSearchOptions
    )
  })

  it('maps BEFORE date to { before: Date }', async () => {
    setupSearch()
    await searchEmails([account], 'BEFORE 2024-06-01', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ before: new Date('2024-06-01') }),
      boundedSearchOptions
    )
  })

  it('throws on invalid BEFORE date format', async () => {
    await expect(searchEmails([account], 'BEFORE Jan 15', 'INBOX', 10)).rejects.toThrow('Invalid date format')
  })

  it('throws on invalid SINCE date format', async () => {
    await expect(searchEmails([account], 'SINCE 01/15/2026', 'INBOX', 10)).rejects.toThrow('Invalid date format')
  })

  it('returns empty criteria for empty string', async () => {
    setupSearch()
    await searchEmails([account], '', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(boundedSearchCriteria({}), boundedSearchOptions)
  })

  it('maps BODY keyword to { body }', async () => {
    setupSearch()
    await searchEmails([account], 'BODY "notice period"', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ body: 'notice period' }),
      boundedSearchOptions
    )
  })

  it('maps TEXT keyword case-insensitively to { text }', async () => {
    setupSearch()
    await searchEmails([account], 'text signed contract', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ text: 'signed contract' }),
      boundedSearchOptions
    )
  })

  it('combines FROM and BODY without adding implicit subject', async () => {
    setupSearch()
    await searchEmails([account], 'FROM smith BODY "notice period"', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ from: 'smith', body: 'notice period' }),
      boundedSearchOptions
    )
  })

  it('combines flags, date, and TEXT without adding implicit subject', async () => {
    setupSearch()
    await searchEmails([account], 'UNREAD SINCE 2026-01-01 TEXT invoice', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ seen: false, since: new Date('2026-01-01'), text: 'invoice' }),
      boundedSearchOptions
    )
  })

  it('does not split SUBJECT phrase when it contains body or text words', async () => {
    setupSearch()
    await searchEmails([account], 'SUBJECT full text search body', 'INBOX', 10)
    expect(mockClient.search).toHaveBeenCalledWith(
      boundedSearchCriteria({ subject: 'full text search body' }),
      boundedSearchOptions
    )
  })
})

// ============================================================================
// resolveSentFolder
// ============================================================================

describe('resolveSentFolder', () => {
  it('returns [Gmail]/Sent Mail for Gmail accounts', async () => {
    mockClient.list.mockResolvedValue([
      { name: 'Sent Mail', path: '[Gmail]/Sent Mail', flags: new Set(['\\Sent']), delimiter: '/' }
    ])

    const result = await resolveSentFolder(account)

    expect(result).toBe('[Gmail]/Sent Mail')
  })

  it('returns Sent Items for Outlook accounts', async () => {
    const outlookAccount: AccountConfig = {
      id: 'test_outlook_com',
      email: 'test@outlook.com',
      password: 'testpass',
      imap: { host: 'outlook.office365.com', port: 993, secure: true },
      smtp: { host: 'smtp.office365.com', port: 587, secure: false }
    }
    mockClient.list.mockResolvedValue([
      { name: 'Sent Items', path: 'Sent Items', flags: new Set(['\\Sent']), delimiter: '/' }
    ])

    const result = await resolveSentFolder(outlookAccount)

    expect(result).toBe('Sent Items')
  })

  it('defaults to Sent for unknown providers', async () => {
    const customAccount: AccountConfig = {
      id: 'test_custom_com',
      email: 'test@custom.com',
      password: 'testpass',
      imap: { host: 'imap.custom.com', port: 993, secure: true },
      smtp: { host: 'smtp.custom.com', port: 465, secure: true }
    }
    mockClient.list.mockResolvedValue([{ name: 'Sent', path: 'Sent', flags: new Set(['\\Sent']), delimiter: '/' }])

    const result = await resolveSentFolder(customAccount)

    expect(result).toBe('Sent')
  })

  it('detects sent folder via \\Sent flag', async () => {
    const customAccount: AccountConfig = {
      id: 'test_zoho_com',
      email: 'test@zoho.com',
      password: 'testpass',
      imap: { host: 'imap.zoho.com', port: 993, secure: true },
      smtp: { host: 'smtp.zoho.com', port: 465, secure: true }
    }
    mockClient.list.mockResolvedValue([
      { name: 'SentMail', path: 'SentMail', flags: new Set(['\\Sent']), delimiter: '/' }
    ])

    const result = await resolveSentFolder(customAccount)

    expect(result).toBe('SentMail')
  })

  it('uses default when folder listing fails', async () => {
    const customAccount: AccountConfig = {
      id: 'test_fail_com',
      email: 'test@fail.com',
      password: 'testpass',
      imap: { host: 'imap.fail.com', port: 993, secure: true },
      smtp: { host: 'smtp.fail.com', port: 465, secure: true }
    }
    mockClient.connect.mockRejectedValueOnce(new Error('IMAP failed'))

    const result = await resolveSentFolder(customAccount)

    expect(result).toBe('Sent')
  })
  it('clears cache if the resolve promise rejects', async () => {
    // We need to bypass the internal try-catch in resolvePromise (lines 294-300)
    // The only thing outside that try-catch that could fail is resolvePromise itself if it was constructed differently,
    // or if we mock a provider-specific check to throw.
    // Actually, the provider-specific checks (lines 287-291) just check host strings.
    // Wait, if listFolders throws, it IS caught by the internal try-catch (line 294-300).
    // So to trigger 310, resolvePromise must throw.
    // This can happen if we mock something that resolvePromise uses but is NOT inside its try-catch.
    // But everything is inside it except the initial assignments.
    // Let's look at the resolvePromise definition again.
    // const resolvePromise = (async () => { ... })()
    // If we can make the account.imap.host.includes throw (e.g. if host is null), it might work.

    const invalidAccount = {
      ...account,
      id: 'invalid-host-account',
      imap: { host: null as any, port: 993, secure: true }
    }

    await expect(resolveSentFolder(invalidAccount)).rejects.toThrow()
    expect(clearSentFolderCache()).toBe(0)
  })

  it('keeps the provider default when the listing has no Sent folder', async () => {
    const neutralAccount = {
      ...account,
      id: 'no-sent-folder',
      imap: { host: 'imap.test.com', port: 993, secure: true }
    }
    mockClient.list.mockResolvedValueOnce([
      { name: 'INBOX', path: 'INBOX', flags: new Set(['\\Inbox']), delimiter: '/' }
    ])

    expect(await resolveSentFolder(neutralAccount)).toBe('Sent')
  })

  it('covers remaining branches in resolveSentFolder', async () => {
    const neutralAccount = { ...account, imap: { host: 'imap.test.com', port: 993, secure: true } }
    // Matching path but no flag
    mockClient.list.mockResolvedValueOnce([{ name: 'Sent', path: 'Sent', flags: new Set(['\\Inbox']), delimiter: '/' }])
    let res = await resolveSentFolder(neutralAccount)
    expect(res).toBe('Sent')

    // Matching flag but different path
    clearSentFolderCache()
    mockClient.list.mockResolvedValueOnce([
      { name: 'MySent', path: 'SentPath', flags: new Set(['\\Sent']), delimiter: '/' }
    ])
    res = await resolveSentFolder(neutralAccount)
    expect(res).toBe('SentPath')
  })
})

// ============================================================================
// appendToFolder
// ============================================================================

describe('appendToFolder', () => {
  it('appends message to folder with \\Seen flag', async () => {
    const message = Buffer.from('raw RFC2822 message')

    const result = await appendToFolder(account, 'Sent', message)

    expect(result).toBe(true)
    expect(mockClient.append).toHaveBeenCalledWith('Sent', message, ['\\Seen'], expect.any(Date))
  })

  it('uses custom flags when provided', async () => {
    const message = Buffer.from('raw message')

    await appendToFolder(account, '[Gmail]/Sent Mail', message, ['\\Seen', '\\Flagged'])

    expect(mockClient.append).toHaveBeenCalledWith(
      '[Gmail]/Sent Mail',
      message,
      ['\\Seen', '\\Flagged'],
      expect.any(Date)
    )
  })

  it('returns false when append returns false', async () => {
    mockClient.append.mockResolvedValue(false)

    const result = await appendToFolder(account, 'Sent', Buffer.from('msg'))

    expect(result).toBe(false)
  })

  it('propagates errors from IMAP connection', async () => {
    mockClient.append.mockRejectedValue(new Error('IMAP APPEND failed'))

    await expect(appendToFolder(account, 'Sent', Buffer.from('msg'))).rejects.toThrow('IMAP APPEND failed')
  })
})

// ============================================================================
// OAuth2 IMAP authentication
// ============================================================================

describe('OAuth2 IMAP authentication', () => {
  const oauth2Account: AccountConfig = {
    id: 'test_outlook_com',
    email: 'test@outlook.com',
    password: '',
    authType: 'oauth2',
    imap: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp.office365.com', port: 587, secure: false },
    oauth2: {
      accessToken: 'outlook-access-token',
      refreshToken: 'outlook-refresh-token',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      clientId: 'test-client-id'
    }
  }

  it('calls ensureValidToken before connecting for OAuth2 accounts', async () => {
    mockClient.list.mockResolvedValue([])

    await listFolders(oauth2Account)

    expect(ensureValidToken).toHaveBeenCalledWith(oauth2Account, { allowInteractive: false })
  })

  it('creates ImapFlow with accessToken for OAuth2 accounts', async () => {
    mockClient.list.mockResolvedValue([])

    await listFolders(oauth2Account)

    expect(ImapFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { user: 'test@outlook.com', accessToken: 'outlook-access-token' }
      })
    )
  })

  it('creates ImapFlow with password for non-OAuth2 accounts', async () => {
    mockClient.list.mockResolvedValue([])

    await listFolders(account)

    expect(ImapFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { user: 'test@gmail.com', pass: 'testpass' }
      })
    )
  })

  it('does not call ensureValidToken for password accounts', async () => {
    mockClient.list.mockResolvedValue([])
    vi.mocked(ensureValidToken).mockClear()

    await listFolders(account)

    expect(ensureValidToken).not.toHaveBeenCalled()
  })
})

// ============================================================================
// clearSentFolderCache
// ============================================================================

describe('clearSentFolderCache', () => {
  it('returns 0 when the cache is empty', () => {
    // Ensure cache is empty
    clearSentFolderCache()

    const count = clearSentFolderCache()
    expect(count).toBe(0)
  })

  it('returns the correct count and clears the cache after resolveSentFolder', async () => {
    // Clear initial state
    clearSentFolderCache()

    mockClient.list.mockResolvedValue([{ name: 'Sent', path: 'Sent', flags: new Set(['\\Sent']), delimiter: '/' }])

    // Populate cache
    await resolveSentFolder(account)
    await resolveSentFolder({ ...account, id: 'another-account' })

    const count = clearSentFolderCache()
    expect(count).toBe(2)

    // Verify it is empty
    expect(clearSentFolderCache()).toBe(0)
  })

  it('invalidates the cache and forces re-resolution', async () => {
    clearSentFolderCache()
    mockClient.list.mockResolvedValue([{ name: 'Sent', path: 'Sent', flags: new Set(['\\Sent']), delimiter: '/' }])

    // First call
    await resolveSentFolder(account)
    expect(mockClient.list).toHaveBeenCalledTimes(1)

    // Second call (should be cached)
    await resolveSentFolder(account)
    expect(mockClient.list).toHaveBeenCalledTimes(1)

    // Clear cache
    clearSentFolderCache()

    // Third call (should re-resolve)
    await resolveSentFolder(account)
    expect(mockClient.list).toHaveBeenCalledTimes(2)
  })
})

// ============================================================================
// resolveDraftsFolder + per-namespace folder caches
// ============================================================================

describe('resolveDraftsFolder', () => {
  beforeEach(() => {
    clearDraftsFolderCache()
  })

  it('prefers the folder flagged Drafts and caches it per account', async () => {
    mockClient.list.mockResolvedValue([
      { name: 'Entwuerfe', path: 'Entwuerfe', flags: new Set(['\\Drafts']), delimiter: '/' }
    ])

    expect(await resolveDraftsFolder(account)).toBe('Entwuerfe')
    expect(await resolveDraftsFolder(account)).toBe('Entwuerfe')
    expect(mockClient.list).toHaveBeenCalledTimes(1)
    expect(clearDraftsFolderCache()).toBe(1)
  })

  it('falls back to the provider default when listing fails', async () => {
    mockClient.list.mockRejectedValue(new Error('NO LIST'))
    expect(await resolveDraftsFolder(account)).toBe('[Gmail]/Drafts')
    expect(await resolveDraftsFolder({ ...account, id: 'custom', imap: { ...account.imap, host: 'imap.x.io' } })).toBe(
      'Drafts'
    )
  })

  it('keeps the provider default when the listing has no Drafts folder', async () => {
    mockClient.list.mockResolvedValueOnce([
      { name: 'INBOX', path: 'INBOX', flags: new Set(['\\Inbox']), delimiter: '/' }
    ])

    expect(await resolveDraftsFolder(account)).toBe('[Gmail]/Drafts')
  })

  it('keeps two namespaces that reuse an account id apart', async () => {
    mockClient.list.mockResolvedValueOnce([
      { name: 'A', path: 'A-Drafts', flags: new Set(['\\Drafts']), delimiter: '/' }
    ])
    mockClient.list.mockResolvedValueOnce([
      { name: 'B', path: 'B-Drafts', flags: new Set(['\\Drafts']), delimiter: '/' }
    ])

    expect(await runAsNamespace('alice', () => resolveDraftsFolder(account))).toBe('A-Drafts')
    expect(await runAsNamespace('bob', () => resolveDraftsFolder(account))).toBe('B-Drafts')
    expect(await runAsNamespace('alice', () => resolveDraftsFolder(account))).toBe('A-Drafts')
    expect(mockClient.list).toHaveBeenCalledTimes(2)

    // A caller's cache_clear drops its own entries only.
    expect(runAsNamespace('alice', () => clearDraftsFolderCache())).toBe(1)
    expect(runAsNamespace('alice', () => clearSentFolderCache())).toBe(0)
    expect(clearDraftsFolderCache()).toBe(1)
  })
})
