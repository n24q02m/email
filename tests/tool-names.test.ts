import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, describe, expect, it } from 'vitest'

function parseToolNames(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw)
  if (
    parsed &&
    typeof parsed === 'object' &&
    'tools' in parsed &&
    Array.isArray(parsed.tools) &&
    parsed.tools.every((tool: unknown) => typeof tool === 'string')
  ) {
    return parsed.tools
  }
  throw new Error('tools_expected.json must contain a string[] "tools" field')
}
const EXPECTED_TOOLS = parseToolNames(readFileSync(new URL('./fixtures/tools_expected.json', import.meta.url), 'utf8'))
const EXPECTED_RESOURCES = [
  'email://docs/messages',
  'email://docs/folders',
  'email://docs/attachments',
  'email://docs/help',
  'email://docs/config',
  'skill://follow-up/SKILL.md',
  'skill://inbox-review/SKILL.md'
]
const EXPECTED_MESSAGE_ACTIONS = [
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
]
const EXPECTED_FOLDER_ACTIONS = ['list', 'status']
const EXPECTED_HELP_TOPICS = ['messages', 'folders', 'attachments', 'config', 'help']
// Each case launches a fresh CLI process over stdio. On Windows with the
// current MCP SDK, cold module startup under concurrent transform load can
// exceed 30 seconds even though the protocol exchange itself completes normally.
const MCP_PROTOCOL_TEST_TIMEOUT_MS = 60_000

describe('public MCP tool surface', { timeout: MCP_PROTOCOL_TEST_TIMEOUT_MS }, () => {
  let client: Client | undefined

  afterEach(async () => {
    await client?.close()
    client = undefined
  })

  async function connectServer() {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve(process.cwd(), 'bin/cli.mjs')],
      env: {
        ...process.env,
        EMAIL_CREDENTIALS: 'test@gmail.com:fake_password',
        NODE_ENV: 'test'
      },
      stderr: 'pipe'
    })
    const stderrChunks: Buffer[] = []
    transport.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    client = new Client({ name: 'email-test-client', version: '0.0.0' })
    try {
      await client.connect(transport)
    } catch (error) {
      const serverStderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      if (serverStderr) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nServer stderr:\n${serverStderr}`, {
          cause: error
        })
      }
      throw error
    }
    return client
  }

  it('identifies itself as `email` in the initialize handshake', async () => {
    const connectedClient = await connectServer()
    const info = connectedClient.getServerVersion()
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as { version: string }

    expect(info?.name).toBe('email')
    // getVersion() only accepts the package.json whose name is @n24q02m/email, so a
    // stale name check would silently report 0.0.0 here instead of the real version.
    expect(info?.version).toBe(pkg.version)
  })

  it('exposes exactly the approved tools and merged messages actions through tools/list', async () => {
    const connectedClient = await connectServer()
    const result = await connectedClient.listTools()
    const tools = result.tools.map((tool) => tool.name)

    expect(tools).toEqual(EXPECTED_TOOLS)
    expect(tools).not.toContain('send')

    const messages = result.tools.find((tool) => tool.name === 'messages')
    expect(messages?.inputSchema.properties?.action).toMatchObject({ enum: EXPECTED_MESSAGE_ACTIONS })

    const folders = result.tools.find((tool) => tool.name === 'folders')
    expect(folders?.inputSchema.properties?.action).toMatchObject({ enum: EXPECTED_FOLDER_ACTIONS })
    expect(folders?.inputSchema.properties).toHaveProperty('folder')
  })

  it('exposes only current documentation resources and help topics', async () => {
    const connectedClient = await connectServer()
    const resources = await connectedClient.listResources()
    const help = (await connectedClient.listTools()).tools.find((tool) => tool.name === 'help')

    expect(resources.resources.map((resource) => resource.uri)).toEqual(EXPECTED_RESOURCES)
    expect(help?.inputSchema.properties?.tool_name).toMatchObject({ enum: EXPECTED_HELP_TOPICS })
    expect(EXPECTED_HELP_TOPICS).not.toContain('send')
  })

  it('documents outbound actions under messages and does not keep a send alias', async () => {
    const connectedClient = await connectServer()
    const helpResult = await connectedClient.callTool({
      name: 'help',
      arguments: { tool_name: 'messages' }
    })
    const helpText = (helpResult.content as Array<{ type: string; text: string }>)[0]?.text ?? ''

    expect(helpResult.isError).toBeFalsy()
    expect(helpText).toContain('### new')
    expect(helpText).toContain('### reply')
    expect(helpText).toContain('### forward')

    const oldToolCall = await connectedClient.callTool({
      name: 'send',
      arguments: { action: 'new', account: 'test@example.com', to: 'recipient@example.com', body: 'test' }
    })
    const oldHelpCall = await connectedClient.callTool({
      name: 'help',
      arguments: { tool_name: 'send' }
    })

    expect(oldToolCall.isError).toBe(true)
    expect(oldHelpCall.isError).toBe(true)
  })
})
