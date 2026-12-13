/**
 * Error Handling Utilities
 * AI-friendly error messages and suggestions for email operations
 */

/**
 * Wording for "no credentials", shared by the MCP tool guard (`registry.ts`)
 * and the `email <tool>` CLI (`src/tool-cli.ts`) so both surfaces agree.
 */
export const NOT_CONFIGURED_MESSAGE =
  'Email credentials are not configured.\n\nPoint EMAIL_ACCOUNTS_FILE at an accounts.toml (multi-account), set EMAIL_CREDENTIALS (or EMAIL_USER + EMAIL_APP_PASSWORD), or run `email auth outlook <address>` for Outlook.'

/**
 * Setup hint for an HTTP multi-user caller with no mailbox. Accounts are
 * provisioned host-side per namespace, so the hint names the operator steps
 * without revealing any server path.
 */
export function namespaceNotConfiguredMessage(namespace: string): string {
  return (
    `No email accounts are configured for user namespace "${namespace}".\n\n` +
    `Ask the server operator to add users/${namespace}/accounts.toml under the server's email data directory, ` +
    `or to run \`email auth outlook <address> --user ${namespace}\` for an Outlook address.`
  )
}

export class EmailMCPError extends Error {
  constructor(
    message: string,
    public code: string,
    public suggestion?: string,
    public details?: unknown
  ) {
    super(message)
    this.name = 'EmailMCPError'
  }

  toJSON() {
    return {
      error: this.name,
      code: this.code,
      message: this.message,
      suggestion: this.suggestion,
      details: this.details
    }
  }
}

/**
 * Wrap an operation failure while preserving the underlying cause for diagnosis.
 */
export function wrapOperationError(operation: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message || cause.name || String(cause) : String(cause)
  const err = new Error(`${operation} failed: ${detail || 'no detail from underlying layer'}`)
  ;(err as Error & { cause?: unknown }).cause = cause
  return err
}

/**
 * Interface for raw error objects before enhancement
 */
interface RawError {
  message?: string
  authenticationFailed?: boolean
  responseCode?: number
  name?: string
  code?: string | number
  status?: number
  reason?: string
}

/**
 * Type guard for record objects
 */
function isRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

// ⚡ Bolt: Extract static properties to a module-scoped constant to avoid recreating the array.
const SAFE_ERROR_PROPS = ['message', 'name', 'code', 'status', 'responseCode'] as const

/**
 * Sanitize error object to remove sensitive information (passwords, tokens)
 */
export function sanitizeErrorDetails(error: unknown): Record<string, unknown> | unknown {
  if (!isRecord(error)) {
    return error
  }

  const safe: Record<string, unknown> = {}

  // ⚡ Bolt: Avoid the `in` operator and `for...of` loop overhead by using direct property access.
  // The `in` operator traverses the prototype chain and is slower than a direct `undefined` check.
  for (let i = 0; i < SAFE_ERROR_PROPS.length; i++) {
    const prop = SAFE_ERROR_PROPS[i]!
    const val = error[prop]
    if (val !== undefined) {
      safe[prop] = val
    }
  }

  return safe
}

/**
 * Enhance email-related errors with helpful context
 */
export function enhanceError(error: unknown): EmailMCPError {
  if (error instanceof EmailMCPError) {
    return error
  }

  const errObj: RawError = isRecord(error) ? error : {}
  const message = typeof errObj.message === 'string' ? errObj.message : 'Unknown error occurred'
  const code = typeof errObj.code === 'string' ? errObj.code : ''
  const closeReason = typeof errObj.reason === 'string' ? errObj.reason.trim() : ''

  // The server dropped the socket before AUTHENTICATE. imapflow then throws
  // "Already logged out" (authenticationFailed) as a second error. That is a
  // closed session, not a completed password refusal.
  if (message === 'Already logged out' || message === 'Unexpected close' || code.startsWith('ClosedAfterConnect')) {
    return new EmailMCPError(
      closeReason
        ? `IMAP server closed the connection before login: ${closeReason}`
        : 'IMAP server closed the connection before login',
      'CONNECTION_ERROR',
      'The IMAP server dropped the session before AUTHENTICATE. Check the host, port, and that IMAP is enabled. For Outlook, run `email auth outlook <address>`.'
    )
  }

  // IMAP authentication errors
  if (
    message.includes('Invalid credentials') ||
    message.includes('AUTHENTICATIONFAILED') ||
    errObj.authenticationFailed === true
  ) {
    return new EmailMCPError(
      'Email authentication failed',
      'AUTH_FAILED',
      'Check that your email and App Password are correct. For Gmail: enable 2FA then create an App Password at https://myaccount.google.com/apppasswords. For Outlook: enable 2FA then create an App Password in security settings.'
    )
  }

  // Connection errors
  if (message.includes('ECONNREFUSED') || message.includes('ENOTFOUND') || message.includes('ETIMEDOUT')) {
    return new EmailMCPError(
      'Cannot connect to email server',
      'CONNECTION_ERROR',
      'Check your internet connection and verify the email server address is correct.'
    )
  }

  // TLS/SSL errors
  if (message.includes('CERT') || message.includes('SSL') || message.includes('TLS')) {
    return new EmailMCPError(
      'TLS/SSL connection error',
      'TLS_ERROR',
      'The email server certificate could not be verified. Check the server address and port.'
    )
  }

  // IMAP mailbox errors
  if (message.includes('Mailbox not found') || message.includes('NO [NONEXISTENT]')) {
    return new EmailMCPError(
      'Mailbox/folder not found',
      'FOLDER_NOT_FOUND',
      'Check the folder name. Use the folders tool to list available folders.'
    )
  }

  // SMTP errors
  if (typeof errObj.responseCode === 'number') {
    return handleSmtpError(error)
  }

  // Configuration errors
  if (message.includes('EMAIL_CREDENTIALS')) {
    return new EmailMCPError(
      'EMAIL_CREDENTIALS environment variable is required',
      'CONFIG_ERROR',
      'Set EMAIL_CREDENTIALS in format: email1:password1,email2:password2'
    )
  }

  // MCP request / elicitation timeout (fail-closed: never auto-send on timeout)
  if (
    code === 'REQUEST_TIMEOUT' ||
    errObj.code === -32001 ||
    message.includes('REQUEST_TIMEOUT') ||
    message.includes('Request timed out')
  ) {
    return new EmailMCPError(
      'Confirmation request timed out waiting for client response; message was not sent',
      'ELICITATION_TIMEOUT',
      'No email was sent. Ensure your MCP client supports 2026-07-28 multi-round-trip elicitation or 2025-11-25 elicitation/create responses, or save cleanly with action: "draft" instead.',
      sanitizeErrorDetails(error)
    )
  }

  // Generic error
  return new EmailMCPError(
    message,
    'UNKNOWN_ERROR',
    'Please check your request and try again',
    sanitizeErrorDetails(error)
  )
}

/**
 * Handle SMTP-specific errors
 */
function handleSmtpError(error: unknown): EmailMCPError {
  const errObj: RawError = isRecord(error) ? error : {}
  const code = typeof errObj.responseCode === 'number' ? errObj.responseCode : 0

  switch (code) {
    case 535:
      return new EmailMCPError(
        'SMTP authentication failed',
        'SMTP_AUTH_FAILED',
        'Check your email and App Password for the sending account.'
      )

    case 550:
      return new EmailMCPError(
        'Recipient address rejected',
        'RECIPIENT_REJECTED',
        'Check the recipient email address is correct and exists.'
      )

    case 552:
    case 554:
      return new EmailMCPError(
        'Message rejected by server',
        'MESSAGE_REJECTED',
        'The email was rejected. It may be too large or flagged as spam.'
      )

    default:
      return new EmailMCPError(
        (typeof errObj.message === 'string' ? errObj.message : undefined) || `SMTP error ${code}`,
        `SMTP_${code}`,
        'Check the SMTP error code and try again.',
        sanitizeErrorDetails(error)
      )
  }
}

// ⚡ Bolt: Cache bigrams and lowercase versions for static valid options to avoid recomputing them on every request.
// Bigrams are represented as 32-bit integers to eliminate string slicing and allocation overhead.
const validOptionBigramCache = new Map<string, { lower: string; bigrams: Set<number> }>()

/**
 * Find the closest matching string from a list of valid options.
 * Uses bigram similarity for fuzzy matching.
 */
export function findClosestMatch(input: string, validOptions: string[]): string | null {
  if (!input || validOptions.length === 0) return null

  const lower = input.toLowerCase()
  // ⚡ Bolt: Fast-path exact/prefix matching loop.
  // This defers the allocation of `inputBigrams` and completely avoids fuzzy logic
  // when a direct or prefix match is found (which is the majority of cases).
  for (const option of validOptions) {
    // ⚡ Bolt: Use original option as key to bypass redundant toLowerCase() calls
    let cached = validOptionBigramCache.get(option)
    if (!cached) {
      const optionLower = option.toLowerCase()
      const bigrams = new Set<number>()
      for (let i = 0; i < optionLower.length - 1; i++) {
        bigrams.add((optionLower.charCodeAt(i) << 16) | optionLower.charCodeAt(i + 1))
      }
      cached = { lower: optionLower, bigrams }
      validOptionBigramCache.set(option, cached)
    }

    if (cached.lower.startsWith(lower) || lower.startsWith(cached.lower)) {
      return option
    }
  }

  // ⚡ Bolt: Fallback to fuzzy matching only if fast-path fails.
  let bestMatch: string | null = null
  let bestScore = 0

  // Pre-compute the input bigrams outside the loop.
  // Use 32-bit integer representation ((char1 << 16) | char2) to avoid string slicing and allocation overhead.
  const inputBigrams = new Set<number>()
  for (let i = 0; i < lower.length - 1; i++) {
    inputBigrams.add((lower.charCodeAt(i) << 16) | lower.charCodeAt(i + 1))
  }

  for (const option of validOptions) {
    const cached = validOptionBigramCache.get(option)!
    let overlap = 0
    for (const b of inputBigrams) {
      if (cached.bigrams.has(b)) overlap++
    }
    const score = (2 * overlap) / (inputBigrams.size + cached.bigrams.size)
    if (score > bestScore && score > 0.4) {
      bestScore = score
      bestMatch = option
    }
  }

  return bestMatch
}

/**
 * Create AI-readable error message
 */
export function aiReadableMessage(error: EmailMCPError): string {
  let message = `Error: ${error.message}`

  if (error.suggestion) {
    message += `\n\nSuggestion: ${error.suggestion}`
  }

  if (error.details) {
    message += `\n\nDetails: ${JSON.stringify(error.details, null, 2)}`
  }

  return message
}

/**
 * Suggest fixes based on error
 */
export function suggestFixes(error: EmailMCPError): string[] {
  const suggestions: string[] = []

  switch (error.code) {
    case 'AUTH_FAILED':
    case 'SMTP_AUTH_FAILED':
      suggestions.push('Verify your App Password is correct (not your regular password)')
      suggestions.push('For Gmail: https://myaccount.google.com/apppasswords')
      suggestions.push('For Outlook: Security settings → App passwords')
      suggestions.push('Ensure 2-Factor Authentication is enabled on your account')
      break

    case 'CONNECTION_ERROR':
      suggestions.push('Check your internet connection')
      suggestions.push('Verify the email server address')
      suggestions.push('Check if a firewall is blocking the connection')
      break

    case 'FOLDER_NOT_FOUND':
      suggestions.push('Use the folders tool to list available folders')
      suggestions.push('Folder names are case-sensitive')
      suggestions.push('Gmail uses labels (e.g. [Gmail]/All Mail) instead of traditional folders')
      break

    case 'CONFIG_ERROR':
      suggestions.push('Set EMAIL_CREDENTIALS environment variable')
      suggestions.push('Format: email1:password1,email2:password2')
      suggestions.push('Passwords with colons can use format: email:password:imap_host')
      break

    case 'ELICITATION_TIMEOUT':
      suggestions.push('No email was sent (fail-closed on confirmation timeout)')
      suggestions.push('Use an MCP 2026-07-28 client or ensure client answers elicitation prompts within the timeout')
      suggestions.push('Use messages action "draft" to compose safely without triggering send confirmation')
      break

    default:
      suggestions.push('Check the error message for details')
      suggestions.push('Try again in a few moments')
      suggestions.push('Verify your email account settings')
  }

  return suggestions
}

/**
 * Wrap async function with error handling
 */
export function withErrorHandling<Args extends unknown[], R>(
  fn: (...args: Args) => Promise<R>
): (...args: Args) => Promise<R> {
  return async (...args: Args): Promise<R> => {
    try {
      return await fn(...args)
    } catch (error) {
      throw enhanceError(error)
    }
  }
}

/**
 * Create a standard error for unknown actions
 */
export function createUnknownActionError(action: string, supportedActions: string): EmailMCPError {
  return new EmailMCPError(`Unknown action: ${action}`, 'VALIDATION_ERROR', `Supported actions: ${supportedActions}`)
}
