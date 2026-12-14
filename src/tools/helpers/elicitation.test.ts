import type { ServerContext } from '@modelcontextprotocol/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const elicitWithFallbackMock = vi.hoisted(() => vi.fn())

vi.mock('@n24q02m/hull', () => ({
  elicitWithFallback: elicitWithFallbackMock
}))

import type { AccountConfig } from './config.js'
import {
  confirmSensitiveOperation,
  describeSensitiveOperation,
  matchesRecipientAllowlist,
  parseAllowlistRule,
  shouldSkipConfirmation
} from './elicitation.js'

function mockContext(overrides: Record<string, unknown> = {}): ServerContext {
  return {
    mcpReq: {
      id: 1,
      method: 'tools/call',
      elicitInput: vi.fn(),
      ...overrides
    }
  } as unknown as ServerContext
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('describeSensitiveOperation', () => {
  it('returns null for non-messages tools and read-only actions', () => {
    expect(describeSensitiveOperation('folders', { action: 'list' }, false)).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'search', query: 'hi' }, false)).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'read', uid: 1 }, false)).toBeNull()
  })

  it('skips elicitation for draft sends, action: draft, or draft-only mode', () => {
    expect(
      describeSensitiveOperation('messages', { action: 'new', to: 'a@b.com', body: 'hello', draft: true }, false)
    ).toBeNull()
    expect(
      describeSensitiveOperation('messages', { action: 'draft', to: 'a@b.com', subject: 'Hi', body: 'hello' }, false)
    ).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'new', to: 'a@b.com', body: 'hello' }, true)).toBeNull()
  })

  it('skips elicitation when required send or trash fields are missing so validation errors surface cleanly', () => {
    expect(describeSensitiveOperation('messages', { action: 'new', body: 'missing to' }, false)).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'forward', to: 'a@b.com' }, false)).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'reply' }, false)).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'trash' }, false)).toBeNull()
    expect(describeSensitiveOperation('messages', { action: 'trash', uids: [] }, false)).toBeNull()
  })

  it('builds confirmation prompts for outbound send actions and trash', () => {
    const newPrompt = describeSensitiveOperation(
      'messages',
      { action: 'new', to: 'a@b.com', subject: 'Hello', body: 'world' },
      false
    )
    expect(newPrompt).toEqual({
      key: 'confirm_send_email',
      message: 'Confirm sending email (new) to a@b.com ("Hello")?'
    })

    const replyPrompt = describeSensitiveOperation('messages', { action: 'reply', uid: 1, body: 'ok' }, false)
    expect(replyPrompt).toEqual({
      key: 'confirm_send_email',
      message: 'Confirm sending email (reply)?'
    })

    const trashPrompt = describeSensitiveOperation(
      'messages',
      { action: 'trash', uids: [1, 2], account: 'me@example.com' },
      false
    )
    expect(trashPrompt).toEqual({
      key: 'confirm_trash_email',
      message: 'Confirm moving 2 message(s) in me@example.com to Trash?'
    })

    const singleTrash = describeSensitiveOperation('messages', { action: 'trash', uid: 7 }, false)
    expect(singleTrash?.message).toBe('Confirm moving 1 message(s) to Trash?')
  })
})

describe('confirmSensitiveOperation', () => {
  it('proceeds immediately for non-sensitive operations and CLI/headless contexts', async () => {
    expect(await confirmSensitiveOperation('messages', { action: 'search' }, mockContext())).toEqual({
      status: 'proceed'
    })
    expect(await confirmSensitiveOperation('messages', { action: 'trash', uid: 1 }, undefined, false)).toEqual({
      status: 'proceed'
    })
    expect(
      await confirmSensitiveOperation(
        'messages',
        { action: 'trash', uid: 1 },
        { mcpReq: { id: 1, method: 'tools/call' } } as unknown as ServerContext,
        false
      )
    ).toEqual({ status: 'proceed' })
    expect(elicitWithFallbackMock).not.toHaveBeenCalled()
  })

  it('returns input_required when elicitWithFallback yields MRTR challenge', async () => {
    const challenge = { resultType: 'input_required', inputRequests: { confirm_trash_email: {} } }
    elicitWithFallbackMock.mockResolvedValue({ status: 'input_required', result: challenge })

    const outcome = await confirmSensitiveOperation('messages', { action: 'trash', uid: 1 }, mockContext(), false)
    expect(outcome).toEqual({ status: 'input_required', result: challenge })
  })

  it('maps accepted, fallback, declined, and cancelled outcomes accurately', async () => {
    elicitWithFallbackMock.mockResolvedValueOnce({ status: 'accepted', data: { confirmed: true }, source: 'mrtr' })
    expect(
      await confirmSensitiveOperation('messages', { action: 'new', to: 'a@b.com', body: 'hi' }, mockContext(), false)
    ).toEqual({ status: 'proceed' })

    elicitWithFallbackMock.mockResolvedValueOnce({
      status: 'fallback',
      data: { confirmed: true },
      reason: 'elicitation_unsupported'
    })
    expect(
      await confirmSensitiveOperation('messages', { action: 'new', to: 'a@b.com', body: 'hi' }, mockContext(), false)
    ).toEqual({ status: 'proceed' })

    elicitWithFallbackMock.mockResolvedValueOnce({ status: 'accepted', data: { confirmed: false }, source: 'legacy' })
    expect(await confirmSensitiveOperation('messages', { action: 'trash', uid: 1 }, mockContext(), false)).toEqual({
      status: 'cancelled',
      reason: 'declined'
    })

    elicitWithFallbackMock.mockResolvedValueOnce({ status: 'declined', data: undefined })
    expect(await confirmSensitiveOperation('messages', { action: 'trash', uid: 1 }, mockContext(), false)).toEqual({
      status: 'cancelled',
      reason: 'declined'
    })

    elicitWithFallbackMock.mockResolvedValueOnce({ status: 'cancelled', data: undefined })
    expect(await confirmSensitiveOperation('messages', { action: 'trash', uid: 1 }, mockContext(), false)).toEqual({
      status: 'cancelled',
      reason: 'cancelled'
    })
  })
})

function makeAccount(overrides: Partial<AccountConfig> = {}): AccountConfig {
  return {
    id: 'bot',
    email: 'bot@gmail.com',
    password: 'pw',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    ...overrides
  }
}

describe('opt-in skip confirmation and recipient allowlist (#1329)', () => {
  it('validates allowlist rules strictly and rejects overly broad wildcards', () => {
    expect(parseAllowlistRule(' Alice@Example.COM ')).toBe('alice@example.com')
    expect(parseAllowlistRule('*@Sub.Example.CO.UK')).toBe('*@sub.example.co.uk')
    expect(parseAllowlistRule('admin@localhost')).toBe('admin@localhost')

    for (const bad of ['', '*', '*@*', '*@*.*', '*@com', '*@*.example.com', '@example.com', 'a b@example.com']) {
      expect(parseAllowlistRule(bad)).toBeNull()
    }
  })

  it('matches only when every extracted recipient matches the allowlist', () => {
    const allow = ['ops@trusted.io', '*@example.com']
    expect(matchesRecipientAllowlist(['ops@trusted.io'], allow)).toBe(true)
    expect(matchesRecipientAllowlist(['Alice <alice@example.com>', 'ops@trusted.io'], allow)).toBe(true)
    expect(matchesRecipientAllowlist(['"Doe, Jane" <jane@example.com>'], allow)).toBe(true)
    expect(matchesRecipientAllowlist(['alice@example.com', 'outsider@evil.org'], allow)).toBe(false)
    expect(matchesRecipientAllowlist(['alice@sub.example.com'], allow)).toBe(false)
    expect(matchesRecipientAllowlist(['alice@notexample.com'], allow)).toBe(false)
    expect(matchesRecipientAllowlist([], allow)).toBe(false)
    expect(matchesRecipientAllowlist(['alice@example.com'], [])).toBe(false)
  })

  it('keeps interactive confirmation enabled by default', async () => {
    const accounts = [makeAccount()]
    elicitWithFallbackMock.mockResolvedValueOnce({ status: 'declined', data: undefined })

    const outcome = await confirmSensitiveOperation(
      'messages',
      { action: 'new', to: 'a@example.com', body: 'hi' },
      mockContext(),
      false,
      { accounts, singleUser: true, env: {} }
    )

    expect(elicitWithFallbackMock).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({ status: 'cancelled', reason: 'declined' })
  })

  it('fails closed in HTTP multi-user mode even when opt-in settings or env vars are present', async () => {
    const accounts = [makeAccount({ skipConfirmation: true, confirmationAllowlist: ['*@example.com'] })]
    const env = { EMAIL_SKIP_CONFIRMATION: 'true', EMAIL_CONFIRMATION_ALLOWLIST: '*@example.com' }

    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', account: 'bot@gmail.com', to: 'a@example.com', body: 'hi' },
        { accounts, singleUser: false, env }
      )
    ).toBe(false)

    elicitWithFallbackMock.mockResolvedValueOnce({ status: 'declined', data: undefined })
    const outcome = await confirmSensitiveOperation(
      'messages',
      { action: 'new', account: 'bot@gmail.com', to: 'a@example.com', body: 'hi' },
      mockContext(),
      false,
      { accounts, singleUser: false, env }
    )
    expect(elicitWithFallbackMock).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({ status: 'cancelled', reason: 'declined' })
  })

  it('skips elicitation in single-user mode when the resolved account sets skipConfirmation = true', async () => {
    const bot = makeAccount({ id: 'bot', email: 'bot@gmail.com', skipConfirmation: true, aliases: ['alerts@bot.dev'] })
    const personal = makeAccount({ id: 'personal', email: 'personal@gmail.com' })
    const accounts = [bot, personal]

    for (const actionArgs of [
      { action: 'new', account: 'bot', to: 'someone@any.com', body: 'hi' },
      { action: 'new', from: 'alerts@bot.dev', to: 'someone@any.com', body: 'hi' },
      { action: 'reply', account: 'bot@gmail.com', uid: 1, body: 'ok' },
      { action: 'forward', account: 'bot@gmail.com', uid: 1, to: 'someone@any.com', body: 'fyi' },
      { action: 'trash', account: 'bot@gmail.com', uid: 1 }
    ]) {
      expect(
        await confirmSensitiveOperation('messages', actionArgs, mockContext(), false, {
          accounts,
          singleUser: true,
          env: {}
        })
      ).toEqual({ status: 'proceed' })
    }
    expect(elicitWithFallbackMock).not.toHaveBeenCalled()

    // Personal account without opt-in and ambiguous multi-account omitted filter both fail closed.
    elicitWithFallbackMock.mockResolvedValue({ status: 'accepted', data: { confirmed: true }, source: 'legacy' })
    await confirmSensitiveOperation(
      'messages',
      { action: 'new', account: 'personal', to: 'a@x.com', body: 'hi' },
      mockContext(),
      false,
      { accounts, singleUser: true, env: {} }
    )
    await confirmSensitiveOperation('messages', { action: 'new', to: 'a@x.com', body: 'hi' }, mockContext(), false, {
      accounts,
      singleUser: true,
      env: {}
    })
    expect(elicitWithFallbackMock).toHaveBeenCalledTimes(2)
  })

  it('enforces confirmation_allowlist across to/cc/bcc and fails closed on reply, trash, or out-of-allowlist cc', async () => {
    const scoped = makeAccount({ confirmationAllowlist: ['oncall@trusted.io', '*@example.com'] })
    const accounts = [scoped]

    expect(
      await confirmSensitiveOperation(
        'messages',
        {
          action: 'new',
          to: 'Alice <alice@example.com>',
          cc: 'oncall@trusted.io, bob@example.com',
          bcc: '"Team, Dev" <dev@example.com>',
          body: 'report'
        },
        mockContext(),
        false,
        { accounts, singleUser: true, env: {} }
      )
    ).toEqual({ status: 'proceed' })
    expect(
      await confirmSensitiveOperation(
        'messages',
        { action: 'forward', uid: 2, to: 'bob@example.com', body: 'fyi' },
        mockContext(),
        false,
        { accounts, singleUser: true, env: {} }
      )
    ).toEqual({ status: 'proceed' })
    expect(elicitWithFallbackMock).not.toHaveBeenCalled()

    // One outsider in Bcc, reply without guaranteed pre-checked IMAP recipient, trash, or unparsed header fail closed.
    elicitWithFallbackMock.mockResolvedValue({ status: 'declined', data: undefined })
    for (const args of [
      { action: 'new', to: 'alice@example.com', bcc: 'outsider@other.net', body: 'leak' },
      { action: 'new', to: 'bad@evil.com <alice@example.com>', body: 'spoof' },
      { action: 'reply', uid: 1, to: 'alice@example.com', body: 're' },
      { action: 'trash', uid: 1 }
    ]) {
      const res = await confirmSensitiveOperation('messages', args, mockContext(), false, {
        accounts,
        singleUser: true,
        env: {}
      })
      expect(res).toEqual({ status: 'cancelled', reason: 'declined' })
    }
    expect(elicitWithFallbackMock).toHaveBeenCalledTimes(4)
  })

  it('supports single-user env vars while letting explicit skipConfirmation = false win', () => {
    const defaultAcc = [makeAccount()]
    const explicitFalseAcc = [makeAccount({ skipConfirmation: false })]

    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', to: 'anyone@wherever.net', body: 'hi' },
        { accounts: defaultAcc, singleUser: true, env: { EMAIL_SKIP_CONFIRMATION: 'true' } }
      )
    ).toBe(true)

    // Explicit per-account opt-out overrides EMAIL_SKIP_CONFIRMATION.
    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', to: 'anyone@wherever.net', body: 'hi' },
        { accounts: explicitFalseAcc, singleUser: true, env: { EMAIL_SKIP_CONFIRMATION: '1' } }
      )
    ).toBe(false)

    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', to: 'alice@example.com', body: 'hi' },
        { accounts: defaultAcc, singleUser: true, env: { EMAIL_CONFIRMATION_ALLOWLIST: '*@example.com' } }
      )
    ).toBe(true)

    // Invalid rule anywhere in EMAIL_CONFIRMATION_ALLOWLIST fails closed.
    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', to: 'alice@example.com', body: 'hi' },
        {
          accounts: defaultAcc,
          singleUser: true,
          env: { EMAIL_CONFIRMATION_ALLOWLIST: '*@example.com, *@*', EMAIL_SKIP_CONFIRMATION: '1' }
        }
      )
    ).toBe(false)

    // Non-string, unclosed quote, escaped quote, missing recipient, ambiguous multi-account, and invalid @ count fail closed.
    expect(matchesRecipientAllowlist(['"Unclosed <alice@example.com>'], ['*@example.com'])).toBe(false)
    expect(matchesRecipientAllowlist(['"Esc \\"Name\\"" <alice@example.com>'], ['*@example.com'])).toBe(true)
    expect(matchesRecipientAllowlist(['a@b@example.com'], ['*@example.com'])).toBe(false)
    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', to: ['alice@example.com'] as unknown as string, body: 'hi' },
        { accounts: [makeAccount({ confirmationAllowlist: ['*@example.com'] })], singleUser: true, env: {} }
      )
    ).toBe(false)
    expect(
      shouldSkipConfirmation(
        'messages',
        { action: 'new', body: 'no-to' },
        { accounts: [makeAccount({ confirmationAllowlist: ['*@example.com'] })], singleUser: true, env: {} }
      )
    ).toBe(false)
  })
})
