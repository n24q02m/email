import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@n24q02m/hull/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@n24q02m/hull/storage')>()
  return {
    ...actual,
    resolveConfig: vi.fn(),
    resolveProfile: vi.fn()
  }
})

vi.mock('./credential-state.js', () => ({
  resolveCredentialState: vi.fn()
}))

vi.mock('./tools/helpers/accounts-file.js', () => ({
  discoverAccountsFile: vi.fn(),
  readAccountsFile: vi.fn()
}))

vi.mock('./tools/helpers/oauth2.js', () => ({
  loadOutlookEmails: vi.fn()
}))

import { resolveConfig, resolveProfile } from '@n24q02m/hull/storage'
import { resolveCredentialState } from './credential-state.js'
import { formatCredentialStatus, inspectCredentialStatus, runStatus } from './status-cli.js'
import { discoverAccountsFile, readAccountsFile } from './tools/helpers/accounts-file.js'
import { loadOutlookEmails } from './tools/helpers/oauth2.js'

describe('status-cli', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveProfile).mockReturnValue('default')
    vi.mocked(discoverAccountsFile).mockResolvedValue(null)
    vi.mocked(resolveConfig).mockResolvedValue({ config: null, source: '' } as any)
    vi.mocked(loadOutlookEmails).mockResolvedValue([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reports accounts.toml accounts without leaking passwords', async () => {
    vi.mocked(resolveCredentialState).mockResolvedValue('configured')
    vi.mocked(discoverAccountsFile).mockResolvedValue({ path: '/tmp/accounts.toml', explicit: false })
    vi.mocked(readAccountsFile).mockResolvedValue([
      { id: 'work', email: 'me@company.com', password: 'super-secret-password', enabled: true },
      { id: 'old', email: 'old@company.com', password: 'secret-2', enabled: false }
    ])

    const report = await inspectCredentialStatus({})
    const output = formatCredentialStatus(report)

    expect(report.state).toBe('configured')
    expect(report.accountsFile.totalAccounts).toBe(2)
    expect(report.accountsFile.enabledAccounts).toBe(1)
    expect(output).toContain('email: configured (accounts-file)')
    expect(output).toContain('/tmp/accounts.toml')
    expect(output).toContain('1/2 enabled: me@company.com, old@company.com')
    expect(output).not.toContain('super-secret-password')
    expect(output).not.toContain('secret-2')
  })

  it('reports env vars, encrypted store, and outlook oauth2 sources safely', async () => {
    vi.mocked(resolveCredentialState).mockResolvedValue('configured')
    vi.mocked(resolveConfig).mockResolvedValue({
      config: { EMAIL_CREDENTIALS: 'a:secret-val' },
      source: 'config.enc'
    } as any)
    vi.mocked(loadOutlookEmails).mockResolvedValue(['live@outlook.com'])

    const report = await inspectCredentialStatus({
      EMAIL_CREDENTIALS: 'u@test.com:very-secret',
      EMAIL_USER: 'u@test.com',
      EMAIL_APP_PASSWORD: 'app-secret'
    })
    const output = formatCredentialStatus(report)

    expect(report.envVars).toEqual({ emailCredentials: true, emailUserAppPassword: true })
    expect(output).toContain('email: configured (env, encrypted-config, outlook-oauth2)')
    expect(output).toContain('env: EMAIL_CREDENTIALS set')
    expect(output).toContain('encrypted config (config.enc): configured')
    expect(output).toContain('outlook oauth2: live@outlook.com')
    expect(output).not.toContain('very-secret')
    expect(output).not.toContain('app-secret')
    expect(output).not.toContain('secret-val')
  })

  it('reports awaiting_setup state clearly', async () => {
    vi.mocked(resolveCredentialState).mockResolvedValueOnce('awaiting_setup')
    vi.mocked(loadOutlookEmails).mockResolvedValueOnce([])
    const awaitingOutput = formatCredentialStatus(await inspectCredentialStatus({}))
    expect(awaitingOutput).toContain('email: not configured')
    expect(awaitingOutput).toContain('email auth outlook <email>')
  })

  it('captures errors from accounts file, encrypted config, and oauth2 reads', async () => {
    vi.mocked(resolveCredentialState).mockResolvedValue('awaiting_setup')
    vi.mocked(discoverAccountsFile).mockResolvedValue({ path: '/bad/accounts.toml', explicit: true })
    vi.mocked(readAccountsFile).mockRejectedValue(new Error('invalid TOML'))
    vi.mocked(resolveConfig).mockRejectedValue(new Error('decrypt failed'))
    vi.mocked(loadOutlookEmails).mockRejectedValue(new Error('token read failed'))

    const report = await inspectCredentialStatus({})
    const output = formatCredentialStatus(report)

    expect(output).toContain('accounts file: error (invalid TOML)')
    expect(output).toContain('encrypted config: error (decrypt failed)')
    expect(output).toContain('outlook oauth2: error (token read failed)')
  })

  it('skips default encrypted store lookup when a named profile is active', async () => {
    vi.mocked(resolveProfile).mockReturnValue('custom')
    vi.mocked(resolveCredentialState).mockResolvedValue('awaiting_setup')

    const report = await inspectCredentialStatus({ EMAIL_PROFILE: 'custom' })
    const output = formatCredentialStatus(report)

    expect(resolveConfig).not.toHaveBeenCalled()
    expect(report.profile).toBe('custom')
    expect(output).toContain('profile: custom')
    expect(report.encryptedConfig.present).toBe(false)
  })

  it('runStatus prints plain text or JSON with exit code 0', async () => {
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk))
      return true
    })
    vi.mocked(resolveCredentialState).mockResolvedValue('configured')

    const codeText = await runStatus([])
    const codeJson = await runStatus(['--json'])

    expect(codeText).toBe(0)
    expect(codeJson).toBe(0)
    expect(writes[0]).toContain('email: configured')
    expect(JSON.parse(writes[1]!).state).toBe('configured')
  })
})
