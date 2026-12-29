import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PerPluginStore, setHomeDirForTesting } from '@n24q02m/hull/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAuth, runLogout } from '../src/auth-cli.js'
import { initServer } from '../src/init-server.js'

vi.mock('../src/auth-cli.js', () => ({
  runAuth: vi.fn(),
  runLogout: vi.fn()
}))

vi.mock('../src/init-server.js', () => ({
  initServer: vi.fn(),
  getVersion: vi.fn(() => '0.0.0-test')
}))

// Dynamic CLI imports can contend with the full Vitest worker pool. Keep this
// suite bounded, but allow the real startup path more than the 5s unit default.
describe('start-server (buildCli wiring)', { timeout: 30_000 }, () => {
  const originalArgv = process.argv
  const originalExit = process.exit
  const originalConsoleError = console.error
  let onceSpy: ReturnType<typeof vi.spyOn>
  let home = ''

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    home = mkdtempSync(join(tmpdir(), 'email-cli-test-'))
    // Both the credential blob (hull home) and the token file (EMAIL_DATA_DIR) must
    // stay inside the temp tree: startup migrates a pre-rename store before buildCli.
    setHomeDirForTesting(home)
    process.env.EMAIL_DATA_DIR = home

    process.argv = ['node', 'scripts/start-server.ts']
    process.exit = vi.fn((_code) => undefined as never) as any
    console.error = vi.fn()
    onceSpy = vi.spyOn(process, 'once').mockImplementation((_event, _listener) => process)
  })

  afterEach(() => {
    process.argv = originalArgv
    process.exit = originalExit
    console.error = originalConsoleError
    setHomeDirForTesting(null)
    delete process.env.EMAIL_DATA_DIR
    delete process.env.EMAIL_PROFILE
    delete process.env.HULL_PROFILE
    vi.restoreAllMocks()
    if (home) {
      rmSync(home, { recursive: true, force: true })
      home = ''
    }
  })

  it('routes the "auth" subcommand to runAuth and does not start the server', async () => {
    process.argv.push('auth')
    vi.mocked(runAuth).mockResolvedValue(undefined)

    await import('./start-server.js')
    await vi.waitFor(() => expect(runAuth).toHaveBeenCalled())

    expect(runAuth).toHaveBeenCalled()
    expect(initServer).not.toHaveBeenCalled()
    expect(process.exit).toHaveBeenCalledWith(0)
  })

  it('routes the "logout" subcommand to runLogout and does not start the server', async () => {
    process.argv.push('logout')
    vi.mocked(runLogout).mockResolvedValue(undefined)

    await import('./start-server.js')
    await vi.waitFor(() => expect(runLogout).toHaveBeenCalled())

    expect(runLogout).toHaveBeenCalled()
    expect(initServer).not.toHaveBeenCalled()
    expect(process.exit).toHaveBeenCalledWith(0)
  })

  it('sends "relay" down the unknown-subcommand path, whose list of subcommands does not name it', async () => {
    process.argv.push('relay')

    await import('./start-server.js')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(process.exit).toHaveBeenCalledWith(2)
    const messages = vi.mocked(console.error).mock.calls.map((call) => String(call[0]))
    const unknown = messages.find((message) => message.startsWith("email: unknown subcommand 'relay'"))
    const listed = unknown?.match(/\(expected one of: (.+)\)$/)?.[1].split(', ')
    expect(listed).toEqual(expect.arrayContaining(['auth', 'logout', 'config', 'messages']))
    expect(listed).not.toContain('relay')
    expect(runAuth).not.toHaveBeenCalled()
    expect(initServer).not.toHaveBeenCalled()
  })

  it('prints --help without a relay command', async () => {
    process.argv.push('--help')
    // Only what reaches stdout before the first exit counts: the real process
    // stops there, while the mocked exit lets the module run on.
    const events: Array<{ out: string } | { exit: unknown }> = []
    process.exit = vi.fn((code) => {
      events.push({ exit: code })
      return undefined as never
    }) as any
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      events.push({ out: String(chunk) })
      return true
    })

    await import('./start-server.js')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    const firstExit = events.findIndex((event) => 'exit' in event)
    expect(events[firstExit]).toEqual({ exit: 0 })
    const help = events
      .slice(0, firstExit)
      .map((event) => ('out' in event ? event.out : ''))
      .join('')
    expect(help).toContain('operator commands:')
    expect(help).not.toMatch(/relay/i)
    expect(initServer).not.toHaveBeenCalled()
  })

  it('starts the server and registers SIGINT/SIGTERM when no subcommand is given', async () => {
    vi.mocked(initServer).mockResolvedValue(undefined as any)

    await import('./start-server.js')
    await vi.waitFor(() => expect(initServer).toHaveBeenCalled())

    expect(runAuth).not.toHaveBeenCalled()
    expect(initServer).toHaveBeenCalled()
    expect(onceSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function))
    expect(onceSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function))
  })

  it('does not exit right after initServer resolves (stdio must stay alive until shutdown)', async () => {
    // Regression guard: Server.connect() (inside initServer) resolves once
    // the transport starts listening, not once the session ends. If
    // `serve()` returned right there, buildCli's own
    // `.then((code) => process.exit(code))` would kill the process
    // immediately after startup instead of keeping the server running.
    vi.mocked(initServer).mockResolvedValue(undefined as any)

    await import('./start-server.js')
    await vi.waitFor(() => expect(initServer).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(process.exit).not.toHaveBeenCalled()
  })

  it('exits 0 once SIGINT fires after the server starts', async () => {
    vi.mocked(initServer).mockResolvedValue(undefined as any)

    let sigintHandler: (() => void) | undefined
    onceSpy.mockImplementation((event: string, listener: (...args: any[]) => void) => {
      if (event === 'SIGINT') sigintHandler = listener as () => void
      return process
    })

    await import('./start-server.js')
    await vi.waitFor(() => expect(initServer).toHaveBeenCalled())
    await vi.waitFor(() => expect(sigintHandler).toBeDefined())

    sigintHandler?.()
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(console.error).toHaveBeenCalledWith('\nShutting down email MCP Server')
    expect(process.exit).toHaveBeenCalledWith(0)
  })

  it('exits with 1 if initServer throws', async () => {
    const error = new Error('Init failed')
    vi.mocked(initServer).mockRejectedValue(error)

    await import('./start-server.js')
    await vi.waitFor(() => expect(initServer).toHaveBeenCalled())
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(console.error).toHaveBeenCalledWith('Failed to start server:', error)
    expect(process.exit).toHaveBeenCalledWith(1)
  })

  it('does not start the server for --http (isHttp resolves immediately, no SIGINT wait)', async () => {
    process.argv.push('--http')
    vi.mocked(initServer).mockResolvedValue(undefined as any)

    await import('./start-server.js')
    await vi.waitFor(() => expect(initServer).toHaveBeenCalled())
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0))

    // http mode's initServer() already blocks until its own shutdown
    // completes (transports/http.ts), so serve() must not add a redundant
    // SIGINT wait -- that would hang the process after a graceful http
    // shutdown, since the http path's own `process.once('SIGINT', ...)`
    // handler already consumed the signal.
    expect(onceSpy).not.toHaveBeenCalled()
  })

  it('prints version and exits 0 without starting the server', async () => {
    process.argv.push('--version')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await import('./start-server.js')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(logSpy).toHaveBeenCalledWith('email 0.0.0-test')
    expect(process.exit).toHaveBeenCalledWith(0)
    expect(initServer).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('routes config status to the built-in handler (isolated store dir: not configured)', async () => {
    process.argv.push('config', 'status')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await import('./start-server.js')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('email: not configured'))
    expect(process.exit).toHaveBeenCalledWith(0)
    expect(initServer).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('migrates the pre-rename credential store (better-email) before config status reads it', async () => {
    // Releases before the rename saved under the PerPluginStore slug 'better-email'
    // (~/.better-email). Startup has to copy that blob into the current store, or an
    // existing install would report "not configured" after the upgrade.
    await new PerPluginStore('better-email').save({ EMAIL_CREDENTIALS: 'user@example.com:app-password' })
    process.argv.push('config', 'status')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await import('./start-server.js')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(logSpy).toHaveBeenCalledWith('email: configured (source: file)')
    expect(process.exit).toHaveBeenCalledWith(0)
    logSpy.mockRestore()
  })

  it('migrates a pre-rename token file (better-email-mcp) into the current data dir', async () => {
    // The other half of the same migration: `email auth` used to save tokens under
    // ~/.better-email-mcp/tokens.json; the CLI must see them under ~/.email without
    // asking the user to authenticate again.
    mkdirSync(join(process.env.EMAIL_DATA_DIR as string, '.better-email-mcp'), { recursive: true })
    writeFileSync(
      join(process.env.EMAIL_DATA_DIR as string, '.better-email-mcp', 'tokens.json'),
      JSON.stringify({
        'user@outlook.com': { accessToken: 'at', refreshToken: 'rt', expiresAt: 1000, clientId: 'cid' }
      })
    )
    process.argv.push('logout', 'user@outlook.com')
    vi.mocked(runLogout).mockResolvedValue(undefined)

    await import('./start-server.js')
    await vi.waitFor(() => expect(runLogout).toHaveBeenCalled())

    expect(existsSync(join(process.env.EMAIL_DATA_DIR as string, '.n24q02m', 'email', 'tokens.json'))).toBe(true)
    expect(existsSync(join(process.env.EMAIL_DATA_DIR as string, '.better-email-mcp', 'tokens.json'))).toBe(true)
  })

  it('applies --profile flag to EMAIL_PROFILE before dispatching buildCli', async () => {
    process.argv.push('--profile', 'work', 'config', 'status')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await import('./start-server.js')
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled())

    expect(process.env.EMAIL_PROFILE).toBe('work')
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('email: not configured'))
    expect(process.exit).toHaveBeenCalledWith(0)
    logSpy.mockRestore()
  })
})

describe('built bin/cli.mjs fast version path', () => {
  const execFileAsync = promisify(execFile)
  const binPath = join(process.cwd(), 'bin', 'cli.mjs')
  const pkgVersion = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { version: string })
    .version

  it.each(['--version', '-V'])('prints email version quickly for %s without loading heavy deps', async (flag) => {
    if (!existsSync(binPath)) {
      await execFileAsync(process.execPath, [join(process.cwd(), 'scripts', 'build-cli.js')], { timeout: 60_000 })
    }
    const start = Date.now()
    const { stdout } = await execFileAsync(process.execPath, [binPath, flag], { timeout: 5000 })
    const elapsed = Date.now() - start
    expect(stdout.trim()).toBe(`email ${pkgVersion}`)
    expect(elapsed).toBeLessThan(2000)
  })
})
