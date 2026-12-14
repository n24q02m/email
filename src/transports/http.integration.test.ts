import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  McpServer,
  PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server'
import { type HttpServerHandle, runHttpServer } from '@n24q02m/hull'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountConfig } from '../tools/helpers/config.js'
import * as senderMod from '../tools/helpers/smtp-client.js'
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
  vi.restoreAllMocks()
  if (handle) {
    await handle.close()
    handle = undefined
  }
})

function makeEmailServer(accounts: AccountConfig[] = TEST_ACCOUNTS): McpServer {
  const server = new McpServer(
    { name: '@n24q02m/email', version: '0.0.0-test' },
    { capabilities: { tools: {}, resources: {} } }
  )
  registerTools(server, accounts, {})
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

  it('skips MRTR confirmation only for single-user opt-in allowlisted recipients (#1329)', async () => {
    const sendSpy = vi.spyOn(senderMod, 'sendNewEmail').mockResolvedValue({
      success: true,
      message_id: '<unattended@example.com>'
    } as never)

    const scopedAccounts: AccountConfig[] = [
      {
        ...TEST_ACCOUNTS[0]!,
        smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
        confirmationAllowlist: ['*@example.com']
      }
    ]
    handle = await runHttpServer(() => makeEmailServer(scopedAccounts), {
      serverName: `email-optin-${Date.now()}`,
      port: 0,
      host: '127.0.0.1'
    })

    const url = `http://${handle.host}:${handle.port}/mcp`
    const envelopeMeta = {
      [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
      [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } },
      [CLIENT_INFO_META_KEY]: { name: 'vitest-scheduled', version: '1.0.0' }
    }
    const callHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'messages'
    }

    const allowedResp = await fetch(url, {
      method: 'POST',
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'messages',
          arguments: {
            action: 'new',
            account: 'test@example.com',
            to: 'digest@example.com',
            subject: 'Scheduled digest',
            body: 'Daily update'
          },
          _meta: envelopeMeta
        }
      })
    })
    expect(allowedResp.status).toBe(200)
    const allowedJson = (await allowedResp.json()) as {
      result?: { resultType?: string; structuredContent?: { message_id?: string } }
    }
    expect(allowedJson.result?.resultType).toBe('complete')
    expect(allowedJson.result?.structuredContent?.message_id).toBe('<unattended@example.com>')
    expect(sendSpy).toHaveBeenCalledTimes(1)

    const externalResp = await fetch(url, {
      method: 'POST',
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'messages',
          arguments: {
            action: 'new',
            account: 'test@example.com',
            to: 'digest@example.com',
            bcc: 'outsider@other.org',
            subject: 'External copy',
            body: 'Should elicit'
          },
          _meta: envelopeMeta
        }
      })
    })
    expect(externalResp.status).toBe(200)
    const externalJson = (await externalResp.json()) as {
      result?: { resultType?: string; inputRequests?: Record<string, unknown> }
    }
    expect(externalJson.result?.resultType).toBe('input_required')
    expect(externalJson.result?.inputRequests?.confirm_send_email).toBeDefined()
    expect(sendSpy).toHaveBeenCalledTimes(1)
  })
})
