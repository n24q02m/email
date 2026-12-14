/**
 * Accounts file: the file-based multi-account credential source.
 *
 * One TOML table per mailbox, the same shape hull's `users.toml` uses for its
 * multi-user token table:
 *
 *     [accounts.work]
 *     email = "me@company.com"
 *     password = "app-password"
 *     imap_host = "imap.company.com"   # optional: skip provider auto-discovery
 *     imap_port = 993                  # optional
 *     smtp_host = "smtp.company.com"   # optional
 *     smtp_port = 587                  # optional
 *     smtp_security = "starttls"       # optional: tls | ssl | starttls | none
 *     aliases = ["team@company.com"]   # optional: other addresses this mailbox may send as
 *     enabled = true                   # optional; false keeps the row but skips it
 *
 * The file is additive, not a replacement: `EMAIL_CREDENTIALS` keeps working
 * exactly as before. When a file is selected it wins over the env vars, so a
 * multi-account deployment has one place that defines the accounts.
 *
 * Validation mirrors `users.toml`: unknown keys, a duplicate mailbox, an empty
 * file and a file with no `[accounts.<id>]` table are all errors that name the
 * file, so a typo never degrades into "no accounts configured".
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse, TomlError } from 'smol-toml'
import { resolveDataDir } from '../../data-dir.js'
import type { SmtpSecurity } from './config.js'
import { EmailMCPError } from './errors.js'
import {
  ACCOUNTS_ENC_FILE_NAME,
  sealAccountsContent,
  unsealAccountsContent,
  unsealSecretValue
} from './token-crypto.js'

/** Env var naming the accounts file, or `off`/`none` to disable the file. */
export const ACCOUNTS_FILE_ENV = 'EMAIL_ACCOUNTS_FILE'

/** File name looked up in the data directory when the env var is unset. */
export const ACCOUNTS_FILE_NAME = 'accounts.toml'

/** Values that turn the file off instead of naming a path. */
const DISABLED_VALUES: Record<string, true> = { off: true, none: true, false: true, '0': true }

/** Keys allowed inside one `[accounts.<id>]` table. */
const ACCOUNT_KEYS = [
  'email',
  'password',
  'imap_host',
  'imap_port',
  'smtp_host',
  'smtp_port',
  'smtp_security',
  'aliases',
  'enabled',
  'skip_confirmation',
  'confirmation_allowlist'
] as const

const ACCOUNT_KEY_SET: Record<string, true> = Object.fromEntries(ACCOUNT_KEYS.map((key) => [key, true]))

const SMTP_SECURITY_VALUES: Record<SmtpSecurity, true> = {
  tls: true,
  ssl: true,
  starttls: true,
  none: true
}

/** One validated account row, still free of provider/server resolution. */
export interface AccountsFileEntry {
  /** Table key under `[accounts.<id>]`; becomes the account id. */
  id: string
  email: string
  password: string
  /** `false` only when the row says `enabled = false`. */
  enabled: boolean
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecurity?: SmtpSecurity
  /**
   * Other addresses this mailbox may send as (custom-domain addresses, provider
   * aliases). The login stays `email`; an alias only changes the From header.
   */
  aliases?: string[]
  /** Opt-in: bypass interactive confirmation for unattended single-user runs (#1329). */
  skipConfirmation?: boolean
  /** Opt-in: skip send confirmation only when every recipient matches (single-user #1329). */
  confirmationAllowlist?: string[]
}

/** Where the accounts file is, and whether the operator named it. */
export interface AccountsFileSelection {
  path: string
  explicit: boolean
}

function isTable(value: unknown): value is Record<string, unknown> {
  // TOML tables parse to plain (null-prototype) objects; arrays and dates do not
  // match this check, so a bare list is rejected where a table is required.
  return Object.prototype.toString.call(value) === '[object Object]'
}

function invalid(message: string, suggestion?: string): EmailMCPError {
  return new EmailMCPError(message, 'ACCOUNTS_FILE_INVALID', suggestion)
}

/**
 * Resolve the accounts-file location.
 *
 * - `EMAIL_ACCOUNTS_FILE` naming a path: that path, resolved against `$HOME`
 *   when relative (an absolute path is taken as-is).
 * - `EMAIL_ACCOUNTS_FILE` set to `off`/`none`/`false`/`0`: the file is disabled
 *   and only the env vars are used.
 * - unset or empty: `<data dir>/accounts.toml` under the home directory.
 */
export function resolveAccountsFilePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): AccountsFileSelection | null {
  const raw = env[ACCOUNTS_FILE_ENV]?.trim()
  if (raw) {
    if (DISABLED_VALUES[raw.toLowerCase()]) return null
    if (raw.includes('\0')) {
      throw invalid(`${ACCOUNTS_FILE_ENV} must not contain a NUL byte`)
    }
    return { path: resolve(home, raw), explicit: true }
  }
  return { path: join(resolveDataDir(env, home), ACCOUNTS_FILE_NAME), explicit: false }
}

/**
 * The accounts file to read, or `null` when none is configured.
 *
 * An explicitly named file that does not exist throws: a mistyped path is a
 * configuration error, not a reason to silently fall back to the env vars.
 * The default path is optional by design, so a missing default file simply
 * means "env-var configuration".
 */
export async function discoverAccountsFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): Promise<AccountsFileSelection | null> {
  const selection = resolveAccountsFilePath(env, home)
  if (!selection) return null
  if (selection.explicit) return selection
  // A missing or unreadable default file simply means "env-var configuration".
  const defaultFileIsPresent = await stat(selection.path).then(
    (info) => info.isFile(),
    () => false
  )
  if (defaultFileIsPresent) return selection

  const encryptedPath = join(resolveDataDir(env, home), ACCOUNTS_ENC_FILE_NAME)
  const encryptedFileIsPresent = await stat(encryptedPath).then(
    (info) => info.isFile(),
    () => false
  )
  return encryptedFileIsPresent ? { path: encryptedPath, explicit: false } : null
}

/**
 * Parse and validate accounts-file text.
 *
 * Throws `AccountsFileError`-shaped `EmailMCPError`s (`ACCOUNTS_FILE_INVALID`)
 * for anything that would otherwise configure the server wrongly: bad TOML, an
 * empty file, no account tables, unknown keys, a duplicate mailbox, a missing
 * required field or an out-of-range port.
 */
export function parseAccountsFile(text: string, path: string): AccountsFileEntry[] {
  const who = `accounts file ${path}`

  if (!text.trim()) {
    throw invalid(
      `${who} is empty`,
      'Add at least one [accounts.<id>] table with email and password, or unset EMAIL_ACCOUNTS_FILE'
    )
  }

  let raw: unknown
  try {
    raw = parse(text)
  } catch (error) {
    const reason = error instanceof TomlError ? error.message : String(error)
    throw invalid(`${who} is not valid TOML`, reason)
  }

  if (!isTable(raw)) {
    throw invalid(`${who} must be a TOML table with an [accounts.<id>] section`)
  }

  const unknownTopLevel = Object.keys(raw).filter((key) => key !== 'accounts')
  if (unknownTopLevel.length > 0) {
    throw invalid(`${who} has unknown key(s): ${unknownTopLevel.join(', ')}`, 'Only [accounts.<id>] tables are allowed')
  }

  const table = raw.accounts
  if (!isTable(table) || Object.keys(table).length === 0) {
    throw invalid(
      `${who} must contain at least one [accounts.<id>] table`,
      'Add [accounts.work] with email and password'
    )
  }

  const entries: AccountsFileEntry[] = []
  const seenEmails = new Map<string, string>()

  for (const [key, value] of Object.entries(table)) {
    const entry = parseAccountEntry(key, value, who)
    const lowerEmail = entry.email.toLowerCase()
    const duplicateOf = seenEmails.get(lowerEmail)
    if (duplicateOf !== undefined) {
      throw invalid(
        `${who}: duplicate email ${entry.email} in accounts.${duplicateOf} and accounts.${entry.id}`,
        'Each mailbox appears once; use a distinct email per account'
      )
    }
    seenEmails.set(lowerEmail, entry.id)
    entries.push(entry)
  }

  // A sender address must name exactly one mailbox, or `from` could not pick
  // the account to send through. Checked after every row is known, so an alias
  // that repeats a later row's email is caught too.
  const seenSenders = new Map(seenEmails)
  for (const entry of entries) {
    for (const alias of entry.aliases ?? []) {
      const lowerAlias = alias.toLowerCase()
      const owner = seenSenders.get(lowerAlias)
      if (owner !== undefined && owner !== entry.id) {
        throw invalid(
          `${who}: alias ${alias} in accounts.${entry.id} is already used by accounts.${owner}`,
          'Each sender address belongs to one account'
        )
      }
      seenSenders.set(lowerAlias, entry.id)
    }
  }

  return entries
}

function requireString(table: Record<string, unknown>, field: string, who: string): string {
  const value = table[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`${who}: ${field} must be a non-empty string`)
  }
  return value.trim()
}

function optionalString(table: Record<string, unknown>, field: string, who: string): string | undefined {
  if (!Object.hasOwn(table, field)) return undefined
  const value = table[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`${who}: ${field} must be a non-empty string`)
  }
  return value.trim()
}

function optionalPort(table: Record<string, unknown>, field: string, who: string): number | undefined {
  if (!Object.hasOwn(table, field)) return undefined
  const value = table[field]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw invalid(`${who}: ${field} must be an integer between 1 and 65535`)
  }
  return value
}

const ADDRESS_PATTERN = /^[^\s@<>,]+@[^\s@<>,]+$/
const EXACT_ALLOWLIST_PATTERN = /^[^\s@<>,*]+@[^\s@<>,*]+$/
const DOMAIN_ALLOWLIST_PATTERN = /^\*@[^\s@<>,*.]+(?:\.[^\s@<>,*.]+)+$/

/**
 * Validate and normalise a recipient allowlist entry (`user@example.com` or `*@example.com`).
 * Returns null for empty strings, malformed addresses, or overly broad wildcards (`*`, `*@*`, `*@*.*`, `*@com`).
 */
export function parseAllowlistRule(raw: string): string | null {
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  if ((normalized.match(/@/g)?.length ?? 0) !== 1) return null
  if (EXACT_ALLOWLIST_PATTERN.test(normalized) || DOMAIN_ALLOWLIST_PATTERN.test(normalized)) {
    return normalized
  }
  return null
}

function optionalConfirmationAllowlist(table: Record<string, unknown>, who: string): string[] | undefined {
  if (!Object.hasOwn(table, 'confirmation_allowlist')) return undefined
  const value = table.confirmation_allowlist
  if (!Array.isArray(value)) {
    throw invalid(
      `${who}: confirmation_allowlist must be a list of recipient or *@domain patterns`,
      'Write confirmation_allowlist = ["*@example.com"] or omit confirmation_allowlist'
    )
  }
  if (value.length === 0) {
    throw invalid(
      `${who}: confirmation_allowlist must contain at least one recipient or *@domain pattern`,
      'Write confirmation_allowlist = ["*@example.com"] or omit confirmation_allowlist'
    )
  }
  const seen = new Set<string>()
  const rules: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw invalid(`${who}: confirmation_allowlist entry ${JSON.stringify(item)} must be a string`)
    }
    const parsed = parseAllowlistRule(item)
    if (parsed === null) {
      throw invalid(
        `${who}: confirmation_allowlist entry ${JSON.stringify(item)} is invalid or overly broad`,
        'Use exact addresses (alice@example.com) or specific domain wildcards (*@example.com)'
      )
    }
    if (seen.has(parsed)) continue
    seen.add(parsed)
    rules.push(parsed)
  }
  return rules
}

function optionalAliases(table: Record<string, unknown>, email: string, who: string): string[] | undefined {
  if (!Object.hasOwn(table, 'aliases')) return undefined
  const value = table.aliases
  if (!Array.isArray(value)) {
    throw invalid(`${who}: aliases must be a list of addresses`, 'Write aliases = ["team@example.com"]')
  }
  const lowerEmail = email.toLowerCase()
  const seen = new Set<string>()
  const aliases: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !ADDRESS_PATTERN.test(item.trim())) {
      throw invalid(`${who}: aliases entry ${JSON.stringify(item)} is not an address`)
    }
    const alias = item.trim()
    const lower = alias.toLowerCase()
    // The account's own address and repeats add nothing; drop them quietly.
    if (lower === lowerEmail || seen.has(lower)) continue
    seen.add(lower)
    aliases.push(alias)
  }
  return aliases
}

function parseAccountEntry(key: string, value: unknown, fileWho: string): AccountsFileEntry {
  const id = key.trim()
  if (!id) {
    throw invalid(`${fileWho}: an [accounts.<id>] table has an empty id`, 'Use a name such as [accounts.work]')
  }
  const who = `${fileWho}: accounts.${id}`

  if (!isTable(value)) {
    throw invalid(`${who} must be a table`, 'Write [accounts.<id>] with email and password keys')
  }

  const unknownKeys = Object.keys(value).filter((field) => !ACCOUNT_KEY_SET[field])
  if (unknownKeys.length > 0) {
    throw invalid(`${who} has unknown key(s): ${unknownKeys.join(', ')}`, `Allowed keys: ${ACCOUNT_KEYS.join(', ')}`)
  }

  if (!Object.hasOwn(value, 'email')) {
    throw invalid(`${who}: email is required`)
  }
  const email = requireString(value, 'email', who)
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw invalid(`${who}: email "${email}" is not an address`)
  }
  const aliases = optionalAliases(value, email, who)

  if (!Object.hasOwn(value, 'password')) {
    throw invalid(
      `${who}: password is required`,
      'Use an app password; Outlook accounts run `email auth outlook <address>`'
    )
  }
  const rawPassword = requireString(value, 'password', who)
  let password: string
  try {
    password = unsealSecretValue(rawPassword)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw invalid(`${who}: password could not be decrypted (${detail})`)
  }

  let enabled = true
  if (Object.hasOwn(value, 'enabled')) {
    const rawEnabled = value.enabled
    if (typeof rawEnabled !== 'boolean') {
      throw invalid(`${who}: enabled must be true or false`)
    }
    enabled = rawEnabled
  }

  let skipConfirmation: boolean | undefined
  if (Object.hasOwn(value, 'skip_confirmation')) {
    const rawSkip = value.skip_confirmation
    if (typeof rawSkip !== 'boolean') {
      throw invalid(`${who}: skip_confirmation must be true or false`)
    }
    skipConfirmation = rawSkip
  }
  const confirmationAllowlist = optionalConfirmationAllowlist(value, who)

  const imapHost = optionalString(value, 'imap_host', who)
  const imapPort = optionalPort(value, 'imap_port', who)
  const smtpHost = optionalString(value, 'smtp_host', who)
  const smtpPort = optionalPort(value, 'smtp_port', who)

  let smtpSecurity: SmtpSecurity | undefined
  const rawSecurity = optionalString(value, 'smtp_security', who)
  if (rawSecurity !== undefined) {
    const normalized = rawSecurity.toLowerCase()
    if (!SMTP_SECURITY_VALUES[normalized as SmtpSecurity]) {
      throw invalid(
        `${who}: smtp_security must be one of ${Object.keys(SMTP_SECURITY_VALUES).join(', ')}`,
        `Got "${rawSecurity}"`
      )
    }
    smtpSecurity = normalized as SmtpSecurity
  }

  if (imapPort !== undefined && imapHost === undefined) {
    throw invalid(`${who}: imap_port requires imap_host`)
  }
  if ((smtpPort !== undefined || smtpSecurity !== undefined) && smtpHost === undefined) {
    throw invalid(`${who}: smtp_port and smtp_security require smtp_host`)
  }

  return {
    id,
    email,
    password,
    enabled,
    ...(imapHost === undefined ? {} : { imapHost }),
    ...(imapPort === undefined ? {} : { imapPort }),
    ...(smtpHost === undefined ? {} : { smtpHost }),
    ...(smtpPort === undefined ? {} : { smtpPort }),
    ...(smtpSecurity === undefined ? {} : { smtpSecurity }),
    ...(aliases === undefined || aliases.length === 0 ? {} : { aliases }),
    ...(skipConfirmation === undefined ? {} : { skipConfirmation }),
    ...(confirmationAllowlist === undefined || confirmationAllowlist.length === 0 ? {} : { confirmationAllowlist })
  }
}

/** Read, decrypt if needed, and validate the accounts file at `path`. */
export async function readAccountsFile(path: string): Promise<AccountsFileEntry[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new EmailMCPError(
        `Accounts file not found: ${path}`,
        'ACCOUNTS_FILE_MISSING',
        `Create ${path} with one [accounts.<id>] table per mailbox, unset ${ACCOUNTS_FILE_ENV} to use EMAIL_CREDENTIALS, or set ${ACCOUNTS_FILE_ENV}=off to disable the file`
      )
    }
    throw invalid(`Accounts file could not be read: ${path}`, code ? `filesystem error ${code}` : undefined)
  }
  let decodedText: string
  try {
    decodedText = unsealAccountsContent(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw invalid(`Accounts file could not be decrypted (${path}): ${detail}`)
  }
  return parseAccountsFile(decodedText, path)
}

/** Validate and write an AES-256-GCM encrypted accounts file to `path` with mode 0600. */
export async function sealAccountsFile(tomlText: string, path: string): Promise<void> {
  parseAccountsFile(tomlText, path)
  const sealed = sealAccountsContent(tomlText)
  if (unsealAccountsContent(sealed) !== tomlText) {
    throw new Error('Encrypted accounts round-trip verification failed')
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, sealed, { mode: 0o600 })
}
