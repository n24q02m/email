/**
 * CLI `status` command inspecting every email credential source.
 *
 * Mirrors `resolveCredentialState()` across:
 * 1. Accounts TOML/encrypted file (`accounts.toml` / `accounts.enc` / `EMAIL_ACCOUNTS_FILE`)
 * 2. Environment variables (`EMAIL_CREDENTIALS` or `EMAIL_USER` + `EMAIL_APP_PASSWORD`)
 * 3. Hull encrypted store (`config.enc` via `resolveConfig`)
 * 4. Outlook OAuth2 token store (`tokens.json` via `loadOutlookEmails`)
 */

import { resolveConfig, resolveProfile } from '@n24q02m/hull/storage'
import { type CredentialState, resolveCredentialState } from './credential-state.js'
import { STORE_PLUGIN } from './data-dir.js'
import { discoverAccountsFile, readAccountsFile } from './tools/helpers/accounts-file.js'
import { loadOutlookEmails } from './tools/helpers/oauth2.js'

const CONFIG_NAMESPACE = 'better-email-mcp'
const REQUIRED_FIELDS = ['EMAIL_CREDENTIALS']

export interface CredentialStatusReport {
  state: CredentialState
  profile: string
  accountsFile: {
    present: boolean
    path?: string
    totalAccounts: number
    enabledAccounts: number
    emails: string[]
    error?: string
  }
  envVars: {
    emailCredentials: boolean
    emailUserAppPassword: boolean
  }
  encryptedConfig: {
    present: boolean
    source?: string
    error?: string
  }
  outlookOAuth2: {
    present: boolean
    emails: string[]
    error?: string
  }
}

/**
 * Inspect all email credential sources without revealing secrets.
 */
export async function inspectCredentialStatus(env: NodeJS.ProcessEnv = process.env): Promise<CredentialStatusReport> {
  const state = await resolveCredentialState()
  const profile = resolveProfile(STORE_PLUGIN, undefined, env)

  const report: CredentialStatusReport = {
    state,
    profile,
    accountsFile: {
      present: false,
      totalAccounts: 0,
      enabledAccounts: 0,
      emails: []
    },
    envVars: {
      emailCredentials: Boolean(env.EMAIL_CREDENTIALS),
      emailUserAppPassword: Boolean(env.EMAIL_USER && env.EMAIL_APP_PASSWORD)
    },
    encryptedConfig: {
      present: false
    },
    outlookOAuth2: {
      present: false,
      emails: []
    }
  }

  try {
    const selection = await discoverAccountsFile(env)
    if (selection) {
      report.accountsFile.present = true
      report.accountsFile.path = selection.path
      const entries = await readAccountsFile(selection.path)
      report.accountsFile.totalAccounts = entries.length
      report.accountsFile.enabledAccounts = entries.filter((entry) => entry.enabled !== false).length
      report.accountsFile.emails = entries.map((entry) => entry.email)
    }
  } catch (error) {
    report.accountsFile.present = true
    report.accountsFile.error = error instanceof Error ? error.message : String(error)
  }

  if (profile === 'default') {
    try {
      const result = await resolveConfig(CONFIG_NAMESPACE, REQUIRED_FIELDS)
      if (result.config?.EMAIL_CREDENTIALS) {
        report.encryptedConfig.present = true
        report.encryptedConfig.source = result.source || 'config.enc'
      }
    } catch (error) {
      report.encryptedConfig.error = error instanceof Error ? error.message : String(error)
    }
  }

  try {
    const emails = await loadOutlookEmails()
    if (emails.length > 0) {
      report.outlookOAuth2.present = true
      report.outlookOAuth2.emails = emails
    }
  } catch (error) {
    report.outlookOAuth2.error = error instanceof Error ? error.message : String(error)
  }

  return report
}

/**
 * Format `CredentialStatusReport` into safe human-readable CLI output.
 */
export function formatCredentialStatus(report: CredentialStatusReport): string {
  const activeSources: string[] = []
  if (report.accountsFile.present && !report.accountsFile.error && report.accountsFile.enabledAccounts > 0) {
    activeSources.push('accounts-file')
  }
  if (report.envVars.emailCredentials || report.envVars.emailUserAppPassword) {
    activeSources.push('env')
  }
  if (report.encryptedConfig.present) {
    activeSources.push('encrypted-config')
  }
  if (report.outlookOAuth2.present) {
    activeSources.push('outlook-oauth2')
  }

  const lines: string[] = []
  if (report.state === 'configured') {
    const sourceText = activeSources.length > 0 ? activeSources.join(', ') : 'detected'
    lines.push(`email: configured (${sourceText})`)
  } else {
    lines.push('email: not configured')
  }

  if (report.profile && report.profile !== 'default') {
    lines.push(`  profile: ${report.profile}`)
  }

  if (report.accountsFile.present) {
    if (report.accountsFile.error) {
      lines.push(`  accounts file: error (${report.accountsFile.error})`)
    } else {
      const accountList = report.accountsFile.emails.join(', ')
      lines.push(
        `  accounts file: ${report.accountsFile.path} (${report.accountsFile.enabledAccounts}/${report.accountsFile.totalAccounts} enabled: ${accountList})`
      )
    }
  }

  if (report.envVars.emailCredentials) {
    lines.push('  env: EMAIL_CREDENTIALS set')
  }
  if (report.envVars.emailUserAppPassword) {
    lines.push('  env: EMAIL_USER + EMAIL_APP_PASSWORD set')
  }

  if (report.encryptedConfig.present) {
    lines.push(`  encrypted config (${report.encryptedConfig.source}): configured`)
  } else if (report.encryptedConfig.error) {
    lines.push(`  encrypted config: error (${report.encryptedConfig.error})`)
  }

  if (report.outlookOAuth2.present) {
    lines.push(`  outlook oauth2: ${report.outlookOAuth2.emails.join(', ')}`)
  } else if (report.outlookOAuth2.error) {
    lines.push(`  outlook oauth2: error (${report.outlookOAuth2.error})`)
  }

  if (report.state === 'awaiting_setup') {
    lines.push('  Run `email auth outlook <email>`, create accounts.toml, or set EMAIL_CREDENTIALS.')
  }

  return lines.join('\n')
}

/**
 * Handler for `email status [--json]`.
 */
export async function runStatus(argv: string[] = []): Promise<number> {
  const report = await inspectCredentialStatus()
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${formatCredentialStatus(report)}\n`)
  }
  return 0
}
