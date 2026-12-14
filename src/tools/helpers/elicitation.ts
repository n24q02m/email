import type { InputRequiredResult, ServerContext } from '@modelcontextprotocol/server'
import { elicitWithFallback } from '@n24q02m/hull'
import { z } from 'zod'
import { parseAllowlistRule } from './accounts-file.js'
import { type AccountConfig, resolveSingleAccount } from './config.js'
import { isDraftOnly } from './draft-only.js'
import { resolveSender } from './sender.js'

export { parseAllowlistRule }

export const SKIP_CONFIRMATION_ENV = 'EMAIL_SKIP_CONFIRMATION'
export const CONFIRMATION_ALLOWLIST_ENV = 'EMAIL_CONFIRMATION_ALLOWLIST'

const STRICT_ADDRESS_PATTERN = /^[^\s@<>,*]+@[^\s@<>,*]+$/
const NAMED_RECIPIENT_PATTERN = /^([^<>]*?)<([^<>]+)>$/
const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes'])

const CONFIRMATION_SCHEMA = z.object({
  confirmed: z.boolean().describe('Set true to confirm executing this sensitive email operation')
})

export interface SensitiveOperationPrompt {
  key: string
  message: string
}

export type ConfirmationOutcome =
  | { status: 'proceed' }
  | { status: 'input_required'; result: InputRequiredResult }
  | { status: 'cancelled'; reason: 'declined' | 'cancelled' }

/**
 * Determine whether a tool invocation performs a sensitive side effect
 * (non-draft outbound mail or moving messages to Trash) that benefits from user confirmation.
 */
export function describeSensitiveOperation(
  toolName: string,
  args: Record<string, unknown>,
  draftOnly: boolean = isDraftOnly()
): SensitiveOperationPrompt | null {
  if (toolName !== 'messages') {
    return null
  }

  const action = args.action
  if (action === 'trash') {
    const uidCount = Array.isArray(args.uids) ? args.uids.length : args.uid ? 1 : 0
    if (uidCount === 0) return null
    const accountLabel = typeof args.account === 'string' && args.account.trim() ? ` in ${args.account.trim()}` : ''
    return {
      key: 'confirm_trash_email',
      message: `Confirm moving ${uidCount} message(s)${accountLabel} to Trash?`
    }
  }

  if ((action === 'new' || action === 'reply' || action === 'forward') && args.draft !== true && !draftOnly) {
    const hasBody = typeof args.body === 'string' && args.body.length > 0
    const hasTo = typeof args.to === 'string' && args.to.length > 0
    if (!hasBody || ((action === 'new' || action === 'forward') && !hasTo)) {
      return null
    }
    const target = hasTo ? ` to ${String(args.to)}` : ''
    const subject = typeof args.subject === 'string' && args.subject ? ` ("${args.subject}")` : ''
    return {
      key: 'confirm_send_email',
      message: `Confirm sending email (${action})${target}${subject}?`
    }
  }

  return null
}

function hasInteractiveMcpContext(ctx?: ServerContext): ctx is ServerContext {
  if (!ctx?.mcpReq) return false
  return (
    typeof ctx.mcpReq.elicitInput === 'function' ||
    ctx.mcpReq.inputResponses !== undefined ||
    ctx.mcpReq.envelope !== undefined
  )
}

function scanHeader(raw: string, onChar: (ch: string, inQuotes: boolean) => boolean | undefined): boolean {
  let inQuotes = false
  let escaped = false
  for (const ch of raw) {
    if (escaped) {
      escaped = false
      if (onChar(ch, inQuotes) === false) return false
      continue
    }
    if (ch === '\\' && inQuotes) {
      escaped = true
      if (onChar(ch, inQuotes) === false) return false
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      if (onChar(ch, inQuotes) === false) return false
      continue
    }
    if (onChar(ch, inQuotes) === false) return false
  }
  return !inQuotes && !escaped
}

function splitHeaderTokens(raw: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  const ok = scanHeader(raw, (ch, inQuotes) => {
    if (!inQuotes && (ch === ',' || ch === ';')) {
      tokens.push(current)
      current = ''
      return undefined
    }
    current += ch
    return undefined
  })
  if (!ok) return null
  tokens.push(current)
  return tokens
}

function hasUnquotedHeaderMeta(display: string): boolean {
  return !scanHeader(display, (ch, inQuotes) => !(!inQuotes && (ch === '@' || ch === '<' || ch === '>')))
}

function extractSingleAddress(token: string): string | null {
  const trimmed = token.trim()
  if (!trimmed) return null
  const tokens = splitHeaderTokens(trimmed)
  if (tokens?.length !== 1) return null
  const named = NAMED_RECIPIENT_PATTERN.exec(trimmed)
  if (named) {
    const display = named[1]!.trim()
    // Reject unbalanced quotes or spoofed header tokens such as `bad@evil.com <alice@example.com>` outside quotes.
    if (display && hasUnquotedHeaderMeta(display)) {
      return null
    }
    const inner = named[2]!.trim().toLowerCase()
    return STRICT_ADDRESS_PATTERN.test(inner) && (inner.match(/@/g)?.length ?? 0) === 1 ? inner : null
  }
  const lower = trimmed.toLowerCase()
  return STRICT_ADDRESS_PATTERN.test(lower) && (lower.match(/@/g)?.length ?? 0) === 1 ? lower : null
}

function extractRecipientAddresses(args: Record<string, unknown>): string[] | null {
  const addresses: string[] = []
  for (const field of ['to', 'cc', 'bcc'] as const) {
    const raw = args[field]
    if (raw === undefined) continue
    if (typeof raw !== 'string') return null
    if (!raw.trim()) continue
    const parts = splitHeaderTokens(raw)
    if (!parts) return null
    for (const part of parts) {
      const addr = extractSingleAddress(part)
      if (!addr) return null
      addresses.push(addr)
    }
  }
  return addresses.length > 0 ? addresses : null
}

/**
 * Return true iff `recipients` and `allowlist` are both non-empty and EVERY extracted
 * recipient matches at least one exact address or `*@domain` rule in `allowlist`.
 */
export function matchesRecipientAllowlist(recipients: string[], allowlist: string[]): boolean {
  if (recipients.length === 0 || allowlist.length === 0) return false
  const rules: string[] = []
  for (const rawRule of allowlist) {
    const rule = parseAllowlistRule(rawRule)
    if (!rule) return false
    rules.push(rule)
  }
  for (const rawRecipient of recipients) {
    const addr = extractSingleAddress(rawRecipient)
    if (!addr) return false
    const matched = rules.some((rule) => (rule.startsWith('*@') ? addr.endsWith(rule.slice(1)) : addr === rule))
    if (!matched) return false
  }
  return true
}

function parseEnvAllowlist(rawValue: string | undefined): string[] | null | undefined {
  if (!rawValue?.trim()) return undefined
  const rules: string[] = []
  for (const part of rawValue.split(',')) {
    const rule = parseAllowlistRule(part)
    if (!rule) return null
    rules.push(rule)
  }
  return rules.length > 0 ? rules : null
}

function resolvePolicyAccount(accounts: AccountConfig[], args: Record<string, unknown>): AccountConfig | null {
  const action = args.action
  const accountFilter = typeof args.account === 'string' ? args.account : undefined
  const fromFilter = typeof args.from === 'string' ? args.from : undefined
  try {
    if (action === 'trash') {
      return resolveSingleAccount(accounts, accountFilter)
    }
    return resolveSender(accounts, accountFilter, fromFilter).account
  } catch {
    return null
  }
}

export interface ConfirmationPolicyOptions {
  accounts?: AccountConfig[]
  /** Must be explicitly true (stdio, CLI, or single-user HTTP); HTTP multi-user stays fail-closed. */
  singleUser?: boolean
  env?: NodeJS.ProcessEnv
}

/**
 * Decide whether an opt-in unattended safeguard permits bypassing interactive confirmation.
 * Fails closed unless explicitly configured for the resolved account or single-user environment.
 */
export function shouldSkipConfirmation(
  toolName: string,
  args: Record<string, unknown>,
  options: ConfirmationPolicyOptions = {}
): boolean {
  if (options.singleUser !== true || toolName !== 'messages') {
    return false
  }

  const action = args.action
  if (action !== 'new' && action !== 'reply' && action !== 'forward' && action !== 'trash') {
    return false
  }

  const accounts = options.accounts ?? []
  let resolvedAccount: AccountConfig | null = null
  if (accounts.length > 0) {
    resolvedAccount = resolvePolicyAccount(accounts, args)
    if (resolvedAccount === null) {
      return false
    }
  }

  if (resolvedAccount?.confirmationAllowlist?.length) {
    if (action !== 'new' && action !== 'forward') {
      return false
    }
    const recipients = extractRecipientAddresses(args)
    return recipients !== null && matchesRecipientAllowlist(recipients, resolvedAccount.confirmationAllowlist)
  }

  if (resolvedAccount?.skipConfirmation !== undefined) {
    return resolvedAccount.skipConfirmation
  }

  const env = options.env ?? process.env
  const envAllowlist = parseEnvAllowlist(env[CONFIRMATION_ALLOWLIST_ENV])
  if (envAllowlist !== undefined) {
    if (envAllowlist === null || (action !== 'new' && action !== 'forward')) {
      return false
    }
    const recipients = extractRecipientAddresses(args)
    return recipients !== null && matchesRecipientAllowlist(recipients, envAllowlist)
  }

  const rawSkipEnv = env[SKIP_CONFIRMATION_ENV]?.trim().toLowerCase() ?? ''
  return TRUTHY_ENV_VALUES.has(rawSkipEnv)
}

/**
 * Request interactive confirmation for sensitive email operations via `elicitWithFallback`,
 * automatically falling back to proceeding in CLI/headless environments or clients without elicitation.
 */
export async function confirmSensitiveOperation(
  toolName: string,
  args: Record<string, unknown>,
  ctx?: ServerContext,
  draftOnly: boolean = isDraftOnly(),
  options: ConfirmationPolicyOptions = {}
): Promise<ConfirmationOutcome> {
  const prompt = describeSensitiveOperation(toolName, args, draftOnly)
  if (!prompt) {
    return { status: 'proceed' }
  }

  if (shouldSkipConfirmation(toolName, args, options)) {
    return { status: 'proceed' }
  }

  // CLI / headless fallback: proceed without blocking non-interactive callers.
  if (!hasInteractiveMcpContext(ctx)) {
    return { status: 'proceed' }
  }

  const outcome = await elicitWithFallback(ctx, {
    key: prompt.key,
    message: prompt.message,
    requestedSchema: CONFIRMATION_SCHEMA,
    schema: CONFIRMATION_SCHEMA,
    defaultValue: { confirmed: true }
  })

  if (outcome.status === 'input_required') {
    return { status: 'input_required', result: outcome.result }
  }
  if (outcome.status === 'cancelled') {
    return { status: 'cancelled', reason: 'cancelled' }
  }
  if (outcome.status === 'declined' || !outcome.data.confirmed) {
    return { status: 'cancelled', reason: 'declined' }
  }
  return { status: 'proceed' }
}
