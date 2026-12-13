import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  McpServer,
  PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server'
import { type HttpServerHandle, runHttpServer } from '@n24q02m/hull'
import { afterEach, describe, expect, it } from 'vitest'
import type { AccountConfig } from '../tools/helpers/config.js'
import { registerTools } from '../tools/registry.js'

const TEST_ACCOUNTS: AccountConfig[] = [
  {
    id: 'test@example.com',
    email: 'test@example.com',
    password: 'dummy',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true }
  }
]

let handle: HttpServerHandle | undefined

afterEach(async () => {
  if (handle) {
    await handle.close()
    handle = undefined
  }
})

function makeEmailServer(): McpServer {
  const server = new McpServer(
    { name: '@n24q02m/email', version: '0.0.0-test' },
    { capabilities: { tools: {}, resources: {} } }
  )
  registerTools(server, TEST_ACCOUNTS, {})
  return server
}

describe('email HTTP dual-era integration', () => {
  it('supports MCP 2026-07-28 server/discover, MRTR confirm_send_email, and 2025-11-25 initialize', async () => {
    handle = await runHttpServer(makeEmailServer, {
      serverName: `email-int-${Date.now()}`,
      port: 0,
      host: '127.0.0.1'
    })

    const url = `http://${handle.host}:${handle.port}/mcp`
    const envelopeMeta = {
      [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
      [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } },
      [CLIENT_INFO_META_KEY]: { name: 'vitest-email-http', version: '1.0.0' }
    }

    const discoverResp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'server/discover'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'server/discover',
        params: { _meta: envelopeMeta }
      })
    })
    expect(discoverResp.status).toBe(200)
    const discoverJson = (await discoverResp.json()) as {
      result?: { supportedVersions?: string[] }
    }
    expect(discoverJson.result?.supportedVersions).toContain('2026-07-28')

    const sendCallResp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'messages'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'messages',
          arguments: {
            action: 'new',
            account: 'test@example.com',
            to: 'recipient@example.com',
            subject: 'MRTR test',
            body: 'Hello'
          },
          _meta: envelopeMeta
        }
      })
    })
    expect(sendCallResp.status).toBe(200)
    const sendCallJson = (await sendCallResp.json()) as {
      result?: {
        resultType?: string
        inputRequests?: Record<string, unknown>
      }
    }
    expect(sendCallJson.result?.resultType).toBe('input_required')
    expect(sendCallJson.result?.inputRequests?.confirm_send_email).toBeDefined()

    const initResp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'legacy-client', version: '1.0.0' }
        }
      })
    })
    expect(initResp.status).toBe(200)
    expect(initResp.headers.get('mcp-session-id')).toBeTruthy()
  })
})
