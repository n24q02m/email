/**
 * Messages Mega Tool
 * All email message operations in one unified interface
 */

import { clearScoped, scopedKey } from '../../tenant.js'
import type { AccountConfig } from '../helpers/config.js'
import { resolveAccounts, resolveSingleAccount } from '../helpers/config.js'
import { refuseInDraftOnly } from '../helpers/draft-only.js'
import { createUnknownActionError, EmailMCPError, withErrorHandling } from '../helpers/errors.js'
import { listFolders, modifyFlags, moveEmails, readEmail, searchEmails, trashEmails } from '../helpers/imap-client.js'
import { type SendInput, send } from './send.js'

// Archive folder paths are cached per account to avoid repeated IMAP calls.
const archiveFolderCache = new Map<string, Promise<string>>()
const DEFAULT_PREVIEW_MAX_CHARS = 4_000
const MAX_PREVIEW_MAX_CHARS = 100_000

/** Clear the archive folder path cache (the caller's entries in multi-user mode) */
export function clearArchiveFolderCache(): number {
  return clearScoped(archiveFolderCache)
}

export interface MessagesInput {
  action:
    | 'search'
    | 'read'
    | 'mark_read'
    | 'mark_unread'
    | 'flag'
    | 'unflag'
    | 'move'
    | 'archive'
    | 'trash'
    | SendInput['action']

  // Target account (optional - defaults to all for search, first for others)
  account?: string

  // Search params
  query?: string
  folder?: string
  limit?: number

  // Read params
  uid?: number
  /** Read a bounded preview (default) or a custom character budget when numeric. */
  preview?: boolean | number
  max_chars?: number
  /** Return the complete body, bypassing the default preview cap. */
  full?: boolean
  uids?: number[]
  // Move params
  destination?: string

  // Send params
  to?: string
  subject?: string
  body?: string
  cc?: string
  bcc?: string
  attachments?: SendInput['attachments']
}

/**
 * Unified messages tool - handles all message operations
 */
export async function messages(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  return withErrorHandling(async () => {
    refuseInDraftOnly('messages', input.action)
    switch (input.action) {
      case 'new':
      case 'reply':
      case 'forward':
      case 'draft':
        return await send(accounts, input as unknown as SendInput)

      case 'search':
        return await handleSearch(accounts, input)

      case 'read':
        return await handleRead(accounts, input)

      case 'mark_read':
        return await handleMarkRead(accounts, input)

      case 'mark_unread':
        return await handleMarkUnread(accounts, input)

      case 'flag':
        return await handleFlag(accounts, input)

      case 'unflag':
        return await handleUnflag(accounts, input)

      case 'move':
        return await handleMove(accounts, input)

      case 'archive':
        return await handleArchive(accounts, input)

      case 'trash':
        return await handleTrash(accounts, input)

      default:
        throw createUnknownActionError(
          input.action,
          'new, reply, forward, draft, search, read, mark_read, mark_unread, flag, unflag, move, archive, trash'
        )
    }
  })()
}

/**
 * Search emails across accounts
 */
async function handleSearch(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  const targetAccounts = resolveAccounts(accounts, input.account)
  const query = input.query || 'UNSEEN'
  const folder = input.folder || 'INBOX'
  const limit = input.limit || 20

  const results = await searchEmails(targetAccounts, query, folder, limit)

  return {
    action: 'search',
    query,
    folder,
    total: results.length,
    accounts_searched: targetAccounts.map((a) => a.email),
    messages: results,
    unavailable_accounts: results.unavailableAccounts ?? []
  }
}

/**
 * Read a single email by UID.
 */
async function handleRead(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  if (!input.uid) {
    throw new EmailMCPError('uid is required for read action', 'VALIDATION_ERROR', 'Provide the email UID from search')
  }

  const wantsFullBody = input.full === true || input.preview === false

  let previewLimit: number | undefined
  if (!wantsFullBody) {
    const requested = typeof input.preview === 'number' ? input.preview : input.max_chars
    const limit = requested ?? DEFAULT_PREVIEW_MAX_CHARS
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PREVIEW_MAX_CHARS) {
      throw new EmailMCPError(
        `max_chars must be an integer between 1 and ${MAX_PREVIEW_MAX_CHARS}`,
        'VALIDATION_ERROR',
        'Use a positive bounded max_chars value, or full:true for the complete body'
      )
    }
    previewLimit = limit
  }

  const account = resolveSingleAccount(accounts, input.account)
  const folder = input.folder || 'INBOX'
  const email = await readEmail(account, input.uid, folder)

  if (previewLimit === undefined) {
    return {
      action: 'read',
      ...email,
      preview: false
    }
  }

  const bodyCharCount = email.body_text.length
  const truncated = bodyCharCount > previewLimit

  return {
    action: 'read',
    ...email,
    body_text: truncated
      ? `${email.body_text.slice(0, previewLimit)}${buildTruncationMarker(bodyCharCount, previewLimit)}`
      : email.body_text,
    preview: true,
    body_truncated: truncated,
    body_char_count: bodyCharCount,
    body_limit: previewLimit,
    ...(truncated
      ? {
          body_truncation_hint: `Body is ${bodyCharCount} characters; pass full:true for the complete body or a larger max_chars (up to ${MAX_PREVIEW_MAX_CHARS}).`
        }
      : {})
  }
}

/**
 * Explicit truncation marker appended to a bounded body. It names the true
 * body length and the escape hatch, so a bounded read never looks complete.
 */
function buildTruncationMarker(totalChars: number, limit: number): string {
  return `\n\n[Truncated: showing ${limit} of ${totalChars} characters (${totalChars - limit} omitted). Pass full:true for the complete body.]`
}

/**
 * Shared helper for flag modification actions (mark_read, mark_unread, flag, unflag)
 */
async function handleFlagModification(
  accounts: AccountConfig[],
  input: MessagesInput,
  action: string,
  flags: string[],
  mode: 'add' | 'remove'
): Promise<any> {
  const uids = input.uids || (input.uid ? [input.uid] : [])
  if (uids.length === 0) {
    throw new EmailMCPError('uid or uids required', 'VALIDATION_ERROR', 'Provide at least one email UID')
  }

  const account = resolveSingleAccount(accounts, input.account)
  const folder = input.folder || 'INBOX'

  const result = await modifyFlags(account, uids, folder, flags, mode)

  return {
    action,
    account: account.email,
    folder,
    ...result
  }
}

/**
 * Mark emails as read
 */
async function handleMarkRead(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  return handleFlagModification(accounts, input, 'mark_read', ['\\Seen'], 'add')
}

/**
 * Mark emails as unread
 */
async function handleMarkUnread(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  return handleFlagModification(accounts, input, 'mark_unread', ['\\Seen'], 'remove')
}

/**
 * Flag (star) emails
 */
async function handleFlag(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  return handleFlagModification(accounts, input, 'flag', ['\\Flagged'], 'add')
}

/**
 * Unflag (unstar) emails
 */
async function handleUnflag(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  return handleFlagModification(accounts, input, 'unflag', ['\\Flagged'], 'remove')
}

/**
 * Move emails to another folder
 */
async function handleMove(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  const uids = input.uids || (input.uid ? [input.uid] : [])
  if (uids.length === 0) {
    throw new EmailMCPError('uid or uids required', 'VALIDATION_ERROR', 'Provide at least one email UID')
  }

  if (!input.destination) {
    throw new EmailMCPError(
      'destination is required for move action',
      'VALIDATION_ERROR',
      'Provide the target folder name. Use folders tool to list available folders.'
    )
  }

  const account = resolveSingleAccount(accounts, input.account)
  const folder = input.folder || 'INBOX'

  const result = await moveEmails(account, uids, folder, input.destination)

  return {
    action: 'move',
    account: account.email,
    from_folder: folder,
    to_folder: input.destination,
    ...result
  }
}

// ⚡ Bolt: Extract regular expressions into module-scoped constants to prevent
// repeated recompilation and garbage collection on every function call.
// This yields a measurable execution speedup during high-frequency folder processing.
const ARCHIVE_PATH_REGEX = /archive|all mail/i
const ARCHIVE_FLAG_REGEX = /archive|all/i

/**
 * Check if a folder is an archive folder based on path or flags
 */
function isArchiveFolder(folder: { path: string; flags: string[] }): boolean {
  if (ARCHIVE_PATH_REGEX.test(folder.path)) {
    return true
  }
  return folder.flags.some((flag) => ARCHIVE_FLAG_REGEX.test(flag))
}

/**
 * Resolve the archive folder path for the given account.
 * Uses provider-specific defaults, then verifies via IMAP folder listing.
 * Results are cached per account.
 */
async function resolveArchiveFolder(account: AccountConfig): Promise<string> {
  const cacheKey = scopedKey(account.id)
  const cached = archiveFolderCache.get(cacheKey)
  if (cached) return cached

  const resolvePromise = (async () => {
    // Provider default when the folder listing finds nothing: the Gmail path only
    // for a Gmail host, otherwise the RFC 6154 name. A failed MOVE now surfaces
    // as MOVE_FAILED instead of a silent success.
    const archiveFolder = account.imap.host.includes('gmail') ? '[Gmail]/All Mail' : 'Archive'

    // Try to find actual archive folder
    try {
      const folders = await listFolders(account)
      const found = folders.find(isArchiveFolder)
      if (found) {
        return found.path
      }
    } catch {
      // Use default if folder listing fails
    }

    return archiveFolder
  })()

  archiveFolderCache.set(cacheKey, resolvePromise)

  try {
    return await resolvePromise
  } catch (err) {
    archiveFolderCache.delete(cacheKey)
    throw err
  }
}

/**
 * Archive emails (move to archive folder)
 */
async function handleArchive(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  const uids = input.uids || (input.uid ? [input.uid] : [])
  if (uids.length === 0) {
    throw new EmailMCPError('uid or uids required', 'VALIDATION_ERROR', 'Provide at least one email UID')
  }

  const account = resolveSingleAccount(accounts, input.account)
  const folder = input.folder || 'INBOX'

  const archiveFolder = await resolveArchiveFolder(account)

  const result = await moveEmails(account, uids, folder, archiveFolder)

  return {
    action: 'archive',
    account: account.email,
    from_folder: folder,
    archive_folder: archiveFolder,
    ...result
  }
}

/**
 * Trash emails
 */
async function handleTrash(accounts: AccountConfig[], input: MessagesInput): Promise<any> {
  const uids = input.uids || (input.uid ? [input.uid] : [])
  if (uids.length === 0) {
    throw new EmailMCPError('uid or uids required', 'VALIDATION_ERROR', 'Provide at least one email UID')
  }

  const account = resolveSingleAccount(accounts, input.account)
  const folder = input.folder || 'INBOX'

  const result = await trashEmails(account, uids, folder)

  return {
    action: 'trash',
    account: account.email,
    folder,
    ...result
  }
}
