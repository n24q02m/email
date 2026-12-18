/**
 * Tool Registry - 5 Public Tools
 * Consolidated registration for maximum coverage with minimal tools
 *
 * Credential-aware: when state is 'awaiting_setup', tools return instructions
 * for supplying credentials (EMAIL_CREDENTIALS or the `email auth` CLI).
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CallToolResult, McpServer, Server, ServerContext, Tool } from '@modelcontextprotocol/server'
import { getState } from '../credential-state.js'
import { callerNamespace } from '../tenant.js'
import { type AttachmentsInput, attachments } from './composite/attachments.js'
import { type ConfigInput, handleConfig } from './composite/config.js'
import { type FoldersInput, folders } from './composite/folders.js'
import { type MessagesInput, messages } from './composite/messages.js'
import { type AccountConfig, loadConfig } from './helpers/config.js'
import { isDraftOnly, restrictTool } from './helpers/draft-only.js'
import { confirmSensitiveOperation } from './helpers/elicitation.js'
import {
  aiReadableMessage,
  EmailMCPError,
  enhanceError,
  findClosestMatch,
  NOT_CONFIGURED_MESSAGE,
  namespaceNotConfiguredMessage
} from './helpers/errors.js'
import { isValidToolName, markStructuredContent, wrapToolResult } from './helpers/security.js'

// Get docs directory path - works for both bundled CLI and unbundled code
const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
// For bundled CLI: __dirname = /bin/, docs at /build/src/docs/
// For unbundled: __dirname = /build/src/tools/, docs at /build/src/docs/
const DOCS_DIR = __dirname.endsWith('bin')
  ? join(__dirname, '..', 'build', 'src', 'docs')
  : join(__dirname, '..', 'docs')

/**
 * Documentation resources for full tool details
 */
const RESOURCES = [
  { uri: 'email://docs/messages', name: 'Messages Tool Docs', file: 'messages.md' },
  { uri: 'email://docs/folders', name: 'Folders Tool Docs', file: 'folders.md' },
  { uri: 'email://docs/attachments', name: 'Attachments Tool Docs', file: 'attachments.md' },
  { uri: 'email://docs/help', name: 'Help Tool Docs', file: 'help.md' },
  { uri: 'email://docs/config', name: 'Config Tool Docs', file: 'config.md' }
]

/**
 * 5 Tools covering full email operations
 * Compressed descriptions for token optimization
 */
export const TOOLS = [
  {
    name: 'messages',
    description:
      'Search, read, manage, compose, draft, and send email messages.\n\nActions (required params -> optional):\n- search (-> account, query="UNSEEN", folder="INBOX", limit=20)\n- read (account, uid -> folder, preview, max_chars, full)\n- mark_read / mark_unread / flag / unflag (account, uid|uids -> folder)\n- move (account, uid|uids, destination -> folder)\n- archive / trash (account, uid|uids -> folder)\n- new (account, to, subject, body -> from, cc, bcc, attachments, draft)\n- reply (account, uid, body -> from, to, folder, attachments, draft)\n- forward (account, uid, to, body -> from, folder, attachments, draft)\n- draft (account, to, subject, body -> uid, folder, from, cc, bcc, attachments)\n\nRead defaults to a bounded preview: at most max_chars (default 4000) with an explicit [Truncated: showing N of M characters] marker, body_truncated, body_char_count and body_truncation_hint. Pass full:true (or preview:false) to read the complete body; preview:<number> or max_chars tune the bound (1-100000).\n\nQuery examples: "UNREAD", "FROM user@example.com", "SINCE 2026-01-01", "UNREAD FROM boss@company.com". Date format MUST be YYYY-MM-DD.\n\nOutbound bodies support plain text or HTML. Attachments use base64 content, max 10 files and 25MB decoded total.',
    annotations: {
      title: 'Messages',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'search',
            'read',
            'mark_read',
            'mark_unread',
            'flag',
            'unflag',
            'move',
            'archive',
            'trash',
            'new',
            'reply',
            'forward',
            'draft'
          ],
          description: 'Action to perform'
        },
        account: { type: 'string', description: 'Account email filter (optional, defaults to all for search)' },
        from: {
          type: 'string',
          description:
            'new/reply/forward/draft: send (or draft) as this address, the account email or one of its aliases (accounts.toml), optionally "Name <address>". Alone it picks the account that owns the address. Default: the account email; a reply defaults to the alias the original was sent to'
        },
        query: {
          type: 'string',
          description:
            'IMAP search query (default: UNSEEN, i.e. unread only; use ALL for every message). Single: UNREAD, FLAGGED, SINCE YYYY-MM-DD, FROM name-or-address, TO address, SUBJECT text, BODY text (message body), TEXT text (headers and body). Combined: UNREAD SINCE 2026-01-01, FROM smith SINCE 2026-01-01, FROM user@example.com BODY invoice. FROM/TO match substrings of the display name or address. SUBJECT, BODY and TEXT take the rest of the query, so put one of them last. Dates MUST use YYYY-MM-DD format (e.g. 2026-03-21). Plain text without a keyword is treated as subject search only, not full-text search.'
        },
        folder: { type: 'string', description: 'Mailbox folder (default: INBOX)' },
        limit: { type: 'number', description: 'Max results for search (default: 20)' },
        uid: { type: 'number', description: 'Email UID (for read/modify single email)' },
        preview: {
          type: ['boolean', 'number'],
          description:
            'Bounded read (default). true uses 4000 chars, a number sets the character budget; false returns the full body'
        },
        max_chars: {
          type: 'number',
          description: 'Preview body limit, integer 1-100000; defaults to 4000 for a bounded read'
        },
        full: {
          type: 'boolean',
          description: 'Return the complete message body, bypassing the default 4000-character preview'
        },
        uids: { type: 'array', items: { type: 'number' }, description: 'Multiple UIDs for batch operations' },
        destination: { type: 'string', description: 'Target folder for move action' },
        to: {
          type: 'string',
          description:
            'Recipient email address (required for new/forward and non-reply draft, optional for reply - auto-derived from original sender)'
        },
        subject: { type: 'string', description: 'Email subject (required for new and non-reply draft)' },
        body: {
          type: 'string',
          description: 'Email body (required for new/reply/forward/draft). Use plain text or HTML, not both.'
        },
        cc: { type: 'string', description: 'CC recipients (comma-separated)' },
        bcc: { type: 'string', description: 'BCC recipients (comma-separated)' },
        draft: {
          type: 'boolean',
          description: 'new/reply/forward: save the message to the Drafts folder instead of sending it'
        },
        attachments: {
          type: 'array',
          description: 'File attachments to include (optional). Max 10 files, total decoded size <= 25MB.',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string', description: 'Attachment filename' },
              content_base64: { type: 'string', description: 'File content encoded as base64' },
              content_type: { type: 'string', description: 'MIME type (optional, e.g. application/pdf)' }
            },
            required: ['filename', 'content_base64']
          }
        }
      },
      required: ['action']
    },
    outputSchema: { type: 'object', additionalProperties: true }
  },
  {
    name: 'folders',
    description:
      'List mailbox folders or read targeted mailbox status metadata.\n\nActions (required params -> optional):\n- list (-> account): folder names, paths, and flags for one or all accounts\n- status (account, folder): IMAP STATUS messages, unseen, and uid_next for exactly one mailbox',
    annotations: {
      title: 'Folders',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'status'],
          description: 'Action to perform'
        },
        account: {
          type: 'string',
          description: 'Account email or ID (required for status; optional list filter, defaults to all)'
        },
        folder: { type: 'string', description: 'Exact mailbox path (required for status, for example INBOX)' }
      },
      required: ['action']
    },
    outputSchema: { type: 'object', additionalProperties: true }
  },
  {
    name: 'attachments',
    description:
      'List and download email attachments.\n\nActions (required params -> optional):\n- list (account, uid -> folder): show attachments with filename, content_type, size\n- download (account, uid, filename -> folder): get base64-encoded content\n\nUse list first to get exact filenames. Case-sensitive. Max 25MB per provider.',
    annotations: {
      title: 'Attachments',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'download'],
          description: 'Action to perform'
        },
        account: { type: 'string', description: 'Account email (required)' },
        uid: { type: 'number', description: 'Email UID (required)' },
        folder: { type: 'string', description: 'Mailbox folder (default: INBOX)' },
        filename: {
          type: 'string',
          description: 'Exact attachment filename from list action (required for download). Case-sensitive.'
        }
      },
      required: ['action', 'account', 'uid']
    },
    outputSchema: { type: 'object', additionalProperties: true }
  },
  {
    name: 'config',
    description:
      'Manage email credential setup and runtime configuration.\n\nSetup actions (credential lifecycle):\n- status: Show current credential state and configured accounts\n- setup_status: Show credential state only (no accounts list; cross-server parity action)\n- setup_start: Show how to supply credentials (EMAIL_CREDENTIALS env var or `email auth` CLI)\n- setup_reset: Clear stored credentials and reset to awaiting_setup state\n- setup_complete: Re-check credential state after credentials were supplied\n\nRuntime actions:\n- set: Update runtime settings (email has no runtime settings; returns ok=false)\n- cache_clear: Clear IMAP folder caches and the OAuth token cache',
    annotations: {
      title: 'Config',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'setup_status', 'setup_start', 'setup_reset', 'setup_complete', 'set', 'cache_clear'],
          description: 'Action to perform'
        }
      },
      required: ['action']
    },
    outputSchema: { type: 'object', additionalProperties: true }
  },
  {
    name: 'help',
    description: 'Get full documentation for a tool. Use when compressed descriptions are insufficient.',
    annotations: {
      title: 'Help',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: {
          type: 'string',
          enum: ['messages', 'folders', 'attachments', 'config', 'help'],
          description: 'Tool to get documentation for'
        }
      },
      required: ['tool_name']
    }
  }
]

/**
 * Register all tools with MCP server
 */

async function handleHelp(args: unknown): Promise<{ tool: string; documentation: string }> {
  const toolName = (args as { tool_name: string }).tool_name
  if (!isValidToolName(toolName)) {
    throw new EmailMCPError(
      `Invalid tool name: ${toolName}`,
      'VALIDATION_ERROR',
      'Valid: messages, folders, attachments, config, help'
    )
  }
  const resource = RESOURCES.find((r) => r.uri === `email://docs/${toolName}`)
  if (!resource) {
    throw new EmailMCPError(`Documentation not found for: ${toolName}`, 'DOC_NOT_FOUND', 'Check tool_name')
  }
  try {
    const content = await readFile(join(DOCS_DIR, resource.file), 'utf-8')
    return { tool: toolName, documentation: content }
  } catch {
    throw new EmailMCPError(`Documentation not found for: ${toolName}`, 'DOC_NOT_FOUND', 'Check tool_name')
  }
}

export type ToolHandler = (accounts: AccountConfig[], args: unknown) => Promise<unknown>

/**
 * The single dispatch table shared by both callers: the MCP server below and
 * the `email <tool> <action>` CLI subcommands (`src/tool-cli.ts`). Keeping one
 * table is what makes the CLI an adapter rather than a second implementation.
 */
const TOOL_HANDLERS: Record<string, ToolHandler> = {
  messages: (accounts, args) => messages(accounts, args as unknown as MessagesInput),
  folders: (accounts, args) => folders(accounts, args as unknown as FoldersInput),
  attachments: (accounts, args) => attachments(accounts, args as unknown as AttachmentsInput),
  config: (accounts, args) => handleConfig(accounts, args as unknown as ConfigInput),
  help: (_, args) => handleHelp(args)
}

/**
 * Resolve the handler for `name`, throwing the same UNKNOWN_TOOL error (with a
 * closest-match suggestion) for both the MCP request path and the CLI.
 */
export function resolveToolHandler(name: string): ToolHandler {
  const handler = TOOL_HANDLERS[name]
  if (!handler) {
    const closest = findClosestMatch(name, VALID_TOOL_NAMES)
    const suggestion = closest ? ` Did you mean '${closest}'?` : ''
    throw new EmailMCPError(
      `Unknown tool: ${name}.${suggestion}`,
      'UNKNOWN_TOOL',
      `Available tools: ${AVAILABLE_TOOLS_STRING}`
    )
  }
  return handler
}

/** Run one tool through the shared dispatch table (used by the tool CLI). */
export async function invokeTool(name: string, accounts: AccountConfig[], args: unknown): Promise<unknown> {
  return resolveToolHandler(name)(accounts, args)
}

// Pre-compute derived values to avoid redundant allocations on every request
const FORMATTED_RESOURCES = RESOURCES.map((r) => ({
  uri: r.uri,
  name: r.name,
  mimeType: 'text/markdown'
}))
const AVAILABLE_RESOURCE_URIS_STRING = RESOURCES.map((r) => r.uri).join(', ')
const VALID_TOOL_NAMES = TOOLS.map((t) => t.name)
const AVAILABLE_TOOLS_STRING = VALID_TOOL_NAMES.join(', ')

export interface RegisterToolsOptions {
  /**
   * Resolve the account list on every tool call instead of using the startup
   * snapshot. HTTP multi-user mode passes `loadCallerConfig`, so each call sees
   * only the mailboxes of the namespace its bearer token maps to.
   */
  resolveAccounts?: () => Promise<AccountConfig[]>
}

function notConfiguredResult(text: string): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text
      }
    ],
    isError: true
  }
}

export function registerTools(
  server: McpServer | Server,
  initialAccounts: AccountConfig[],
  options: RegisterToolsOptions = {}
) {
  const { resolveAccounts } = options
  // Mutable reference: updated when credentials are saved after startup
  let accounts = initialAccounts
  const rpcServer = 'server' in server ? server.server : server

  rpcServer.setRequestHandler('tools/list', async () => ({
    tools: (isDraftOnly() ? TOOLS.map(restrictTool) : TOOLS) as unknown as Tool[]
  }))

  // Register static doc resources through McpServer when available so we coexist
  // with SkillsExtension (`skill://` resource templates); fall back to low-level
  // Server request handlers for unit-test mocks or direct Server instances.
  if ('registerResource' in server && typeof server.registerResource === 'function') {
    for (const resource of RESOURCES) {
      server.registerResource(resource.name, resource.uri, { mimeType: 'text/markdown' }, async () => ({
        contents: [
          {
            uri: resource.uri,
            mimeType: 'text/markdown',
            text: await readFile(join(DOCS_DIR, resource.file), 'utf-8')
          }
        ]
      }))
    }
  } else {
    rpcServer.setRequestHandler('resources/list', async () => ({
      resources: FORMATTED_RESOURCES
    }))

    rpcServer.setRequestHandler('resources/read', async (request) => {
      const { uri } = request.params
      const resource = RESOURCES.find((r) => r.uri === uri)

      if (!resource) {
        throw new EmailMCPError(
          `Resource not found: ${uri}`,
          'RESOURCE_NOT_FOUND',
          `Available: ${AVAILABLE_RESOURCE_URIS_STRING}`
        )
      }

      const content = await readFile(join(DOCS_DIR, resource.file), 'utf-8')
      return {
        contents: [{ uri, mimeType: 'text/markdown', text: content }]
      }
    })
  }

  rpcServer.setRequestHandler('tools/call', async (request, ctx?: ServerContext) => {
    const { name, arguments: args } = request.params

    if (!args) {
      return notConfiguredResult('Error: No arguments provided')
    }

    try {
      const handler = resolveToolHandler(name)

      // Credential guard: when not configured, return setup instructions.
      // Help and config manage the credential lifecycle themselves (docs need no credentials).
      // In stdio mode, missing creds are caught up-front in init-server.ts (process.exit(1)).
      let callAccounts = accounts
      if (resolveAccounts) {
        callAccounts = await resolveAccounts()
        if (name !== 'help' && name !== 'config' && callAccounts.length === 0) {
          const namespace = callerNamespace()
          return notConfiguredResult(
            namespace === null ? NOT_CONFIGURED_MESSAGE : namespaceNotConfiguredMessage(namespace)
          )
        }
      } else if (name !== 'help' && name !== 'config' && accounts.length === 0) {
        const credState = getState()
        if (credState === 'configured') {
          // Credentials were saved after startup (e.g. `email auth`): reload accounts
          accounts = await loadConfig()
          callAccounts = accounts
        } else {
          return notConfiguredResult(NOT_CONFIGURED_MESSAGE)
        }
      }

      const configInput = name === 'config' ? (args as unknown as ConfigInput) : undefined
      const confirmation = await confirmSensitiveOperation(name, args as Record<string, unknown>, ctx, undefined, {
        accounts: callAccounts,
        singleUser: callerNamespace() === null
      })
      if (confirmation.status === 'input_required') {
        return confirmation.result as never
      }
      if (confirmation.status === 'cancelled') {
        const cancelledPayload: Record<string, unknown> = {
          cancelled: true,
          action: (args as Record<string, unknown>).action,
          reason: confirmation.reason,
          message: `Operation cancelled (${confirmation.reason})`
        }
        return {
          content: [{ type: 'text', text: wrapToolResult(name, JSON.stringify(cancelledPayload, null, 2)) }],
          structuredContent: markStructuredContent(name, cancelledPayload)
        }
      }

      const result = await handler(callAccounts, args)

      // A server instance is reused for every MCP request in one session. After a
      // successful reset, clear the in-memory account snapshot as well as the
      // durable store so the next tool call cannot continue with deleted credentials.
      if (configInput?.action === 'setup_reset' && !resolveAccounts) {
        accounts.length = 0
      }

      const jsonText = JSON.stringify(result, null, 2)
      return {
        content: [
          {
            type: 'text',
            text: wrapToolResult(name, jsonText)
          }
        ],
        // help returns markdown-style docs by design (constraint: no structured envelope).
        // External-content tools (messages, attachments) get an untrusted-source marker
        // at the envelope level since structuredContent bypasses wrapToolResult's XML tag.
        ...(name !== 'help'
          ? { structuredContent: markStructuredContent(name, result as Record<string, unknown>) }
          : {})
      }
    } catch (error) {
      const enhancedError = error instanceof EmailMCPError ? error : enhanceError(error)

      return notConfiguredResult(aiReadableMessage(enhancedError))
    }
  })
}
