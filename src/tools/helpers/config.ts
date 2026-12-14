/**
 * Configuration Parser
 * Parses EMAIL_CREDENTIALS env var and auto-discovers IMAP/SMTP settings
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { callerNamespace, namespaceDir } from '../../tenant.js'
import { ACCOUNTS_FILE_NAME, discoverAccountsFile, readAccountsFile } from './accounts-file.js'
import { EmailMCPError } from './errors.js'
import type { OAuth2Tokens } from './oauth2.js'
import { isOutlookDomain, loadOutlookEmails, loadStoredTokens } from './oauth2.js'

export interface ServerConfig {
  host: string
  port: number
  secure: boolean
}

export interface AccountConfig {
  id: string
  email: string
  password: string
  authType?: 'password' | 'oauth2'
  imap: ServerConfig
  smtp: ServerConfig
  oauth2?: OAuth2Tokens
  /** `false` only for an accounts-file row that says `enabled = false`. */
  enabled?: boolean
  /** Other addresses this mailbox may send as; the login stays `email`. */
  aliases?: string[]
  /** Opt-in: bypass interactive confirmation for unattended single-user runs (#1329). */
  skipConfirmation?: boolean
  /** Opt-in: skip send confirmation only when every recipient matches (single-user #1329). */
  confirmationAllowlist?: string[]
}

/** Well-known email provider settings */
const GMAIL_SETTINGS = {
  imap: { host: 'imap.gmail.com', port: 993, secure: true },
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true }
}

const OUTLOOK_SETTINGS = {
  imap: { host: 'outlook.office365.com', port: 993, secure: true },
  smtp: { host: 'smtp.office365.com', port: 587, secure: false }
}

const YAHOO_SETTINGS = {
  imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
  smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true }
}

const ICLOUD_SETTINGS = {
  imap: { host: 'imap.mail.me.com', port: 993, secure: true },
  smtp: { host: 'smtp.mail.me.com', port: 587, secure: false }
}

const ZOHO_SETTINGS = {
  imap: { host: 'imap.zoho.com', port: 993, secure: true },
  smtp: { host: 'smtp.zoho.com', port: 465, secure: true }
}

const PROTONMAIL_SETTINGS = {
  imap: { host: 'imap.protonmail.ch', port: 993, secure: true },
  smtp: { host: 'smtp.protonmail.ch', port: 465, secure: true }
}

const PROVIDER_MAP: Record<string, { imap: ServerConfig; smtp: ServerConfig }> = {
  'gmail.com': GMAIL_SETTINGS,
  'googlemail.com': GMAIL_SETTINGS,
  'outlook.com': OUTLOOK_SETTINGS,
  'hotmail.com': OUTLOOK_SETTINGS,
  'live.com': OUTLOOK_SETTINGS,
  'yahoo.com': YAHOO_SETTINGS,
  'icloud.com': ICLOUD_SETTINGS,
  'me.com': ICLOUD_SETTINGS,
  'zoho.com': ZOHO_SETTINGS,
  'protonmail.com': PROTONMAIL_SETTINGS
}

// ⚡ Bolt: Pre-compute Object.entries(PROVIDER_MAP) once at module load to avoid
// recreating the array of arrays on every call to discoverSettings.
// This yields a ~6.5x speedup for subdomain lookups.
const PROVIDER_MAP_ENTRIES = Object.entries(PROVIDER_MAP)

/**
 * Auto-discover IMAP/SMTP settings from email domain
 */
function discoverSettings(email: string): { imap: ServerConfig; smtp: ServerConfig } | null {
  const atIndex = email.indexOf('@')
  if (atIndex === -1) return null
  const domain = email.substring(atIndex + 1).toLowerCase()
  if (!domain) return null

  // Check exact domain match
  if (PROVIDER_MAP[domain]) {
    return PROVIDER_MAP[domain]
  }

  // Check if subdomain matches (e.g. user@work.gmail.com)
  for (let i = 0; i < PROVIDER_MAP_ENTRIES.length; i++) {
    const entry = PROVIDER_MAP_ENTRIES[i]!
    if (domain.endsWith(`.${entry[0]}`)) {
      return entry[1]
    }
  }

  // Any other OAuth-routed Microsoft domain -- a regional consumer domain such
  // as hotmail.fr, or one declared via OUTLOOK_EXTRA_DOMAINS -- is served by
  // the same Outlook endpoints. Without this, the account is routed to OAuth
  // but then dropped because no IMAP/SMTP servers can be found for it.
  if (isOutlookDomain(email)) {
    return OUTLOOK_SETTINGS
  }

  return null
}

/**
 * Generate a safe ID from email address
 */
function emailToId(email: string): string {
  return email.replace(/[@.]/g, '_').toLowerCase()
}

/**
 * Parse a credential segment as a TCP port. Returns the number only when it
 * is all-digits and within the valid 1-65535 range, otherwise undefined.
 */
function parsePort(segment: string): number | undefined {
  if (!/^\d+$/.test(segment)) return undefined
  const port = Number(segment)
  return port >= 1 && port <= 65535 ? port : undefined
}

/**
 * Whether a credential segment looks like an IMAP host. A dotted name
 * (hostname or IPv4 literal) qualifies, and so does the literal `localhost`
 * — the latter lets users point an account at a local IMAP proxy.
 */
function looksLikeHost(segment: string): boolean {
  return segment.includes('.') || segment.toLowerCase() === 'localhost'
}

/**
 * Whether a segment looks like a port attempt
 */
const isPortSegment = (s: string) => /^\d+$/.test(s)

export type SmtpSecurity = 'tls' | 'ssl' | 'starttls' | 'none'

function isSmtpSecurity(segment: string): segment is SmtpSecurity {
  return /^(tls|ssl|starttls|none)$/i.test(segment)
}

/**
 * Extract SMTP segments from the tail of the credential string
 */
function extractSmtpSegments(tail: string[]): {
  smtpHost?: string
  smtpPort?: number
  smtpSecurity?: SmtpSecurity
} {
  let smtpSecurity: SmtpSecurity | undefined
  let smtpHost: string | undefined
  let smtpPort: number | undefined

  // 1. Optional SMTP security keyword at end
  let poppedSecurity = false
  if (tail.length >= 4 && isSmtpSecurity(tail.at(-1)!)) {
    smtpSecurity = tail.at(-1)!.toLowerCase() as SmtpSecurity
    tail.pop()
    poppedSecurity = true
  }

  // 2. SMTP host + port
  const canHaveSmtpHostPort =
    tail.length >= 5 && isPortSegment(tail.at(-1)!) && looksLikeHost(tail.at(-2)!) && looksLikeHost(tail.at(-4) ?? '')
  if (canHaveSmtpHostPort) {
    smtpPort = parsePort(tail.at(-1)!)
    tail.pop()
    smtpHost = tail.pop()
  }

  // 3. SMTP host without explicit port
  if (!smtpHost && poppedSecurity && tail.length >= 3 && looksLikeHost(tail.at(-1)!)) {
    smtpHost = tail.pop()
  }

  // If security keyword was tentatively popped but no SMTP host was found, restore it
  if (poppedSecurity && !smtpHost) {
    tail.push(smtpSecurity!)
    smtpSecurity = undefined
  }

  return { smtpHost, smtpPort, smtpSecurity }
}

/**
 * Extract IMAP segments from the tail of the credential string
 */
function extractImapSegments(tail: string[]): {
  imapHost?: string
  imapPort?: number
} {
  let imapHost: string | undefined
  let imapPort: number | undefined

  if (tail.length >= 3 && isPortSegment(tail.at(-1)!) && looksLikeHost(tail.at(-2)!)) {
    imapPort = parsePort(tail.at(-1)!)
    tail.pop()
    imapHost = tail.pop()
  } else if (looksLikeHost(tail.at(-1)!)) {
    imapHost = tail.pop()
  }

  return { imapHost, imapPort }
}

/**
 * Parse password, custom IMAP/SMTP host+port from the colon-separated
 * segments of a credential entry (`parts[0]` is the email).
 *
 * Full canonical format (closes #634 — symmetric to IMAP override):
 *   email:password:imap_host[:imap_port[:smtp_host[:smtp_port[:smtp_security]]]]
 *
 * Backward-compatible tails (most-specific first):
 *  - `...:imap_host:imap_port:smtp_host:smtp_port:smtp_security`
 *  - `...:imap_host:imap_port:smtp_host:smtp_port`
 *  - `...:imap_host:imap_port:smtp_host` (smtp uses defaults: 587 + starttls)
 *  - `...:imap_host:imap_port` -- existing behaviour, SMTP guessed
 *  - `...:imap_host`           -- existing, default IMAP port + SMTP guessed
 *  - else: whole tail is password (embedded colons preserved)
 *
 * Detection is greedy from the END so passwords with embedded colons keep
 * working when no host suffix is supplied.
 */
function parsePasswordAndHost(parts: string[]): {
  password: string
  customImapHost?: string
  customImapPort?: number
  customSmtpHost?: string
  customSmtpPort?: number
  customSmtpSecurity?: SmtpSecurity
} {
  if (parts.length === 2) {
    // email:password
    return { password: parts[1]! }
  }

  // Mutable tail; pop SMTP, then IMAP, then rest is password.
  const tail = parts.slice(1)

  const { smtpHost, smtpPort, smtpSecurity } = extractSmtpSegments(tail)
  const { imapHost, imapPort } = extractImapSegments(tail)

  // Whatever remains (after the email shift) is the password.
  const password = tail.join(':')

  return {
    password,
    customImapHost: imapHost,
    customImapPort: imapPort,
    customSmtpHost: smtpHost,
    customSmtpPort: smtpPort,
    customSmtpSecurity: smtpSecurity
  }
}

/**
 * Create an account config for OAuth2-only (Outlook) email-only entry
 */
async function createOAuth2Account(email: string): Promise<AccountConfig | null> {
  if (!isOutlookDomain(email)) return null

  const discovered = discoverSettings(email)
  if (!discovered) return null

  const account: AccountConfig = {
    id: emailToId(email),
    email,
    password: '',
    authType: 'oauth2',
    imap: discovered.imap,
    smtp: discovered.smtp
  }

  const tokens = await loadStoredTokens(email)
  if (tokens) account.oauth2 = tokens
  return account
}

/**
 * Apply Outlook-specific OAuth2 settings if applicable
 */
async function applyOutlookOAuth2(account: AccountConfig): Promise<void> {
  if (isOutlookDomain(account.email)) {
    account.authType = 'oauth2'
    const tokens = await loadStoredTokens(account.email)
    if (tokens) {
      account.oauth2 = tokens
    }
  }
}

/**
 * Build SMTP ServerConfig from explicit host/port/security override.
 * Defaults follow standard mail-submission conventions:
 *  - `tls` / `ssl` → secure=true, default port 465 (implicit TLS / SMTPS)
 *  - `starttls`    → secure=false, default port 587 (submission + STARTTLS)
 *  - `none`        → secure=false, default port 25 (rare, plain SMTP)
 *  - unspecified   → secure=false, default port 587 (matches modern default)
 */
function buildSmtpConfig(host: string, port?: number, security?: SmtpSecurity): ServerConfig {
  if (security === 'tls' || security === 'ssl') {
    return { host, port: port ?? 465, secure: true }
  }
  if (security === 'none') {
    return { host, port: port ?? 25, secure: false }
  }
  // starttls or unspecified
  return { host, port: port ?? 587, secure: false }
}

/**
 * Resolve IMAP/SMTP server configuration. SMTP override (host[:port[:sec]])
 * takes precedence; otherwise SMTP is guessed from the IMAP host (existing
 * behaviour). When neither IMAP nor SMTP is custom, auto-discover from
 * provider table. Closes #634 for asymmetric SMTP/IMAP topologies.
 */
function resolveServerConfig(
  email: string,
  customImapHost?: string,
  customImapPort?: number,
  customSmtpHost?: string,
  customSmtpPort?: number,
  customSmtpSecurity?: SmtpSecurity
): { imap: ServerConfig; smtp: ServerConfig } | null {
  if (customImapHost) {
    // Default to standard implicit-TLS IMAPS (993). A non-993 port is
    // treated as plaintext/STARTTLS -- the common shape for a local proxy.
    const port = customImapPort ?? 993
    const imap = { host: customImapHost, port, secure: port === 993 }
    const smtp = customSmtpHost
      ? buildSmtpConfig(customSmtpHost, customSmtpPort, customSmtpSecurity)
      : // Guess SMTP from IMAP host (legacy)
        { host: customImapHost.replace('imap.', 'smtp.'), port: 587, secure: false }
    return { imap, smtp }
  }

  // No custom IMAP — env-var SMTP override is still honoured for accounts
  // whose provider IS auto-discoverable but whose SMTP MUST route elsewhere
  // (rare; primary use is corporate IMAP+SMTP both custom).
  const discovered = discoverSettings(email)
  if (!discovered) {
    if (customSmtpHost) {
      console.error(
        'Cannot auto-discover IMAP for the provided email. Custom SMTP alone is not enough — provide IMAP host too: email:password:imap.server.com:993:smtp.server.com:587:starttls'
      )
    } else {
      console.error('Cannot auto-discover settings for the provided email. Use format: email:password:imap.server.com')
    }
    return null
  }
  const smtp = customSmtpHost ? buildSmtpConfig(customSmtpHost, customSmtpPort, customSmtpSecurity) : discovered.smtp
  return { imap: discovered.imap, smtp }
}

/**
 * Handle an OAuth2-only (email-only) entry
 */
async function handleOAuth2OnlyEntry(email: string): Promise<AccountConfig | null> {
  const account = await createOAuth2Account(email)
  if (account) return account

  console.error('Skipping invalid credential entry (expected email:password)')
  return null
}

/** Explicit account fields, shared by the env parser and the accounts file. */
export interface AccountFields {
  email: string
  password: string
  /** Account id; defaults to the email with `@`/`.` replaced by `_`. */
  id?: string
  /** `false` keeps the account configured but out of every tool call. */
  enabled?: boolean
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecurity?: SmtpSecurity
  /** Other addresses the account may send as (accounts-file `aliases`). */
  aliases?: string[]
  skipConfirmation?: boolean
  confirmationAllowlist?: string[]
}

/**
 * Build one account from explicit fields. This is the single construction path
 * for both credential sources: the `EMAIL_CREDENTIALS` parser below hands it the
 * segments it split, and the accounts file hands it the TOML row, so provider
 * discovery, port defaults and Outlook OAuth2 behave identically either way.
 *
 * Returns `null` when IMAP/SMTP cannot be resolved (unknown provider and no
 * explicit host) — the caller decides whether that is a skip or an error.
 */
export async function buildAccount(fields: AccountFields): Promise<AccountConfig | null> {
  const email = fields.email.trim()

  // Auto-discover or use custom host (SMTP override applied if provided)
  const servers = resolveServerConfig(
    email,
    fields.imapHost,
    fields.imapPort,
    fields.smtpHost,
    fields.smtpPort,
    fields.smtpSecurity
  )
  if (!servers) return null

  const account: AccountConfig = {
    id: fields.id?.trim() || emailToId(email),
    email,
    password: fields.password,
    authType: 'password',
    imap: servers.imap,
    smtp: servers.smtp,
    ...(fields.enabled === false ? { enabled: false } : {}),
    ...(fields.aliases?.length ? { aliases: [...fields.aliases] } : {}),
    ...(fields.skipConfirmation !== undefined ? { skipConfirmation: fields.skipConfirmation } : {}),
    ...(fields.confirmationAllowlist?.length ? { confirmationAllowlist: [...fields.confirmationAllowlist] } : {})
  }

  // Outlook domains use OAuth2 by default. An explicit custom IMAP host means
  // the account is routed through a proxy with password auth — honour that.
  if (!fields.imapHost) {
    await applyOutlookOAuth2(account)
  }

  return account
}

/**
 * Handle a standard password-based entry
 */
async function handlePasswordEntry(email: string, parts: string[]): Promise<AccountConfig | null> {
  const { password, customImapHost, customImapPort, customSmtpHost, customSmtpPort, customSmtpSecurity } =
    parsePasswordAndHost(parts)

  return buildAccount({
    email,
    password,
    imapHost: customImapHost,
    imapPort: customImapPort,
    smtpHost: customSmtpHost,
    smtpPort: customSmtpPort,
    smtpSecurity: customSmtpSecurity
  })
}

/**
 * Parse a single credential entry
 */
async function parseSingleCredential(entry: string): Promise<AccountConfig | null> {
  const trimmed = entry.trim()
  if (!trimmed) return null

  const parts = trimmed.split(':')
  const email = parts[0]!.trim()

  // Outlook/Hotmail/Live: email-only entry is valid (OAuth2, no password needed)
  if (parts.length < 2) {
    return handleOAuth2OnlyEntry(email)
  }

  return handlePasswordEntry(email, parts)
}

/**
 * Parse EMAIL_CREDENTIALS environment variable
 *
 * Supported formats:
 * - Simple: email1:password1,email2:password2
 * - Custom IMAP host: email1:password1:imap.custom.com,email2:password2
 * - Custom IMAP host + port: email:password:imap.custom.com:1993
 * - Custom IMAP + SMTP (closes #634): email:password:imap.custom.com:993:smtp.custom.com:587:starttls
 *   - SMTP host alone: email:password:imap.custom.com:993:smtp.custom.com (port 587, starttls)
 *   - SMTP host + port: email:password:imap.custom.com:993:smtp.custom.com:587 (starttls)
 *   - SMTP security keyword: `tls` / `ssl` (implicit TLS, default port 465) |
 *     `starttls` (STARTTLS upgrade, default port 587) | `none` (plain, port 25)
 * - Local IMAP proxy: email:password:localhost:1993 (the literal `localhost`
 *   is accepted as a host even though it has no dot; each account may use its
 *   own host and port)
 * - Passwords with commas are NOT supported (use env var per account instead)
 *
 * For passwords containing colons, append the host segment to disambiguate:
 *   email:password_with:colon:imap_host
 */
export async function parseCredentials(envValue: string): Promise<AccountConfig[]> {
  if (!envValue || envValue.trim() === '') {
    return []
  }

  const entries = envValue.split(',')
  const results = await Promise.all(entries.map(parseSingleCredential))
  return results.filter((a): a is AccountConfig => a !== null)
}

/**
 * Load and validate configuration.
 *
 * Resolution order: `EMAIL_ACCOUNTS_FILE` (when a file is selected) wins over
 * every env var, then `EMAIL_CREDENTIALS` (which `resolveCredentialState` may
 * have filled from `EMAIL_USER` + `EMAIL_APP_PASSWORD`, the legacy encrypted
 * config or saved Outlook tokens). Returns `[]` when nothing is configured.
 */
export async function loadConfig(): Promise<AccountConfig[]> {
  const accountsFile = await discoverAccountsFile()
  if (accountsFile) {
    return loadAccountsFile(accountsFile.path)
  }

  const credentials = process.env.EMAIL_CREDENTIALS
  if (!credentials) {
    return []
  }
  return parseCredentials(credentials)
}

import { ACCOUNTS_ENC_FILE_NAME } from './token-crypto.js'

/** Path of a multi-user namespace's accounts file: `<data dir>/users/<namespace>/accounts.toml`. */
export function namespaceAccountsFile(namespace: string): string {
  return join(namespaceDir(namespace), ACCOUNTS_FILE_NAME)
}

/** Path of a multi-user namespace's encrypted accounts file: `<data dir>/users/<namespace>/accounts.enc`. */
export function namespaceAccountsEncFile(namespace: string): string {
  return join(namespaceDir(namespace), ACCOUNTS_ENC_FILE_NAME)
}

/**
 * Accounts of the current caller.
 *
 * Outside HTTP multi-user mode there is one principal and this is `loadConfig()`.
 * For a multi-user caller only that caller's namespace is read:
 * `<data dir>/users/<namespace>/accounts.toml` when it exists, plus every
 * Outlook address with a grant saved in that namespace's `tokens.json` (by
 * `email auth outlook <address> --user <namespace>`) that the file does not
 * already list. The server-wide sources (`EMAIL_ACCOUNTS_FILE`,
 * `EMAIL_CREDENTIALS`, the legacy config) are never consulted, so a caller can
 * reach neither the operator's mailboxes nor another caller's.
 *
 * Called once per tool call, so an edited file applies on the next call.
 */
export async function loadCallerConfig(): Promise<AccountConfig[]> {
  const namespace = callerNamespace()
  if (namespace === null) return loadConfig()

  const tomlPath = namespaceAccountsFile(namespace)
  const encPath = namespaceAccountsEncFile(namespace)
  const path = existsSync(tomlPath) ? tomlPath : encPath
  const accounts = existsSync(path) ? await loadAccountsFile(path) : []
  const listed = new Set(accounts.map((account) => account.email.toLowerCase()))
  for (const email of await loadOutlookEmails()) {
    if (listed.has(email)) continue
    const account = await createOAuth2Account(email)
    if (account) accounts.push(account)
  }
  return accounts
}

/**
 * Turn validated accounts-file rows into accounts.
 *
 * A row whose servers cannot be resolved is an error naming that account, never
 * a silent skip: a mailbox that vanishes from the list is worse than a boot
 * failure that says which row to fix.
 */
async function loadAccountsFile(path: string): Promise<AccountConfig[]> {
  const entries = await readAccountsFile(path)
  return Promise.all(
    entries.map(async (entry) => {
      const account = await buildAccount(entry)
      if (!account) {
        throw new EmailMCPError(
          `Cannot resolve IMAP/SMTP settings for accounts.${entry.id} (${entry.email})`,
          'ACCOUNTS_FILE_INVALID',
          `Set imap_host (and smtp_host for a non-standard server) in ${path}`
        )
      }
      return account
    })
  )
}

/** The mode the current account list runs in, as reported by `config status`. */
export type AccountMode = 'none' | 'single' | 'multi'

/** Whether an account takes part in tool calls (`enabled = false` opts out). */
export function isAccountEnabled(account: AccountConfig): boolean {
  return account.enabled !== false
}

/** Accounts that tool calls may use. */
export function enabledAccounts(accounts: AccountConfig[]): AccountConfig[] {
  return accounts.filter(isAccountEnabled)
}

/**
 * `single` with exactly one usable account, `multi` with two or more, `none`
 * when nothing is configured (or every row is disabled).
 */
export function accountMode(accounts: AccountConfig[]): AccountMode {
  const enabled = enabledAccounts(accounts).length
  if (enabled === 0) return 'none'
  return enabled === 1 ? 'single' : 'multi'
}

export function resolveAccount(accounts: AccountConfig[], query: string): AccountConfig {
  const lower = query.toLowerCase().trim()

  const exact: AccountConfig[] = []
  const partial: AccountConfig[] = []

  for (const a of accounts) {
    const lowerEmail = a.email.toLowerCase()
    // The id is matched case-insensitively too: an accounts-file table key is
    // operator-chosen (`[accounts.Work]`), not normalised like a derived id.
    if (lowerEmail === lower || a.id.toLowerCase() === lower) exact.push(a)
    else if (lowerEmail.includes(lower)) partial.push(a)
  }

  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) {
    return exact[0]! // Should not happen with well-formed IDs, but fallback safely
  }

  if (partial.length === 0)
    throw new EmailMCPError(
      `Account not found: ${query}`,
      'ACCOUNT_NOT_FOUND',
      `Available accounts: ${accounts.map((a) => a.email).join(', ')}`
    )
  if (partial.length > 1)
    throw new EmailMCPError(
      'Multiple accounts matched. Specify the exact account email.',
      'AMBIGUOUS_ACCOUNT',
      `Matched: ${partial.map((a) => a.email).join(', ')}`
    )
  return partial[0]!
}

/**
 * Resolve the one account an action must act on, with optional filter.
 *
 * When a filter is omitted and exactly one account is enabled it is used. With
 * several enabled accounts there is no safe guess, so the call is rejected and
 * the error names every account to choose from. `enabled = false` rows are never
 * selected.
 */
export function resolveSingleAccount(accounts: AccountConfig[], accountFilter?: string): AccountConfig {
  if (!accountFilter?.trim()) {
    const usable = enabledAccounts(accounts)
    if (usable.length === 0) {
      throw new EmailMCPError(
        'No email accounts configured',
        'NO_ACCOUNTS',
        'Set EMAIL_ACCOUNTS_FILE (accounts.toml), EMAIL_CREDENTIALS, or EMAIL_USER + EMAIL_APP_PASSWORD'
      )
    }
    if (usable.length > 1) {
      const choices = usable.map((a) => a.email).join(', ')
      throw new EmailMCPError(
        `Account is required: ${usable.length} accounts are configured (${choices})`,
        'AMBIGUOUS_ACCOUNT',
        'Pass account: the exact address, or the account id'
      )
    }
    return usable[0]!
  }

  const resolved = resolveAccounts(accounts, accountFilter)
  if (resolved.length > 1) {
    const choices = resolved.map((a) => a.email).join(', ')
    throw new EmailMCPError(
      `Multiple accounts matched "${accountFilter}". Specify the exact account email.`,
      'AMBIGUOUS_ACCOUNT',
      `Matched: ${choices}`
    )
  }
  return resolved[0]!
}

/**
 * Resolve the accounts a fan-out action should read from.
 *
 * Disabled rows are skipped; a query that names only a disabled account fails
 * with `ACCOUNT_DISABLED` instead of returning an empty fan-out.
 */
export function resolveAccounts(accounts: AccountConfig[], query?: string): AccountConfig[] {
  if (accounts.length === 0) {
    throw new EmailMCPError(
      'No email accounts configured',
      'NO_ACCOUNTS',
      'Set EMAIL_ACCOUNTS_FILE (accounts.toml), EMAIL_CREDENTIALS, or EMAIL_USER + EMAIL_APP_PASSWORD'
    )
  }
  const usable = enabledAccounts(accounts)
  if (usable.length === 0) {
    throw new EmailMCPError(
      'Every configured account is disabled',
      'NO_ACCOUNTS',
      `Set enabled = true for at least one account in the accounts file (disabled: ${accounts.map((a) => a.email).join(', ')})`
    )
  }
  if (!query) return usable
  const lower = query.toLowerCase().trim()

  const exact: AccountConfig[] = []
  const partial: AccountConfig[] = []

  for (const a of accounts) {
    const lowerEmail = a.email.toLowerCase()
    // The id is matched case-insensitively too: an accounts-file table key is
    // operator-chosen (`[accounts.Work]`), not normalised like a derived id.
    if (lowerEmail === lower || a.id.toLowerCase() === lower) exact.push(a)
    else if (lowerEmail.includes(lower)) partial.push(a)
  }

  const matched = exact.length > 0 ? exact : partial
  const enabledMatches = matched.filter(isAccountEnabled)

  if (enabledMatches.length === 0) {
    if (matched.length === 0) {
      throw new EmailMCPError(
        `Account not found: ${query}`,
        'ACCOUNT_NOT_FOUND',
        `Available accounts: ${usable.map((a) => a.email).join(', ')}`
      )
    }
    throw new EmailMCPError(
      `Account is disabled: ${matched.map((a) => a.email).join(', ')}`,
      'ACCOUNT_DISABLED',
      'Set enabled = true for this account in the accounts file'
    )
  }

  return enabledMatches
}
