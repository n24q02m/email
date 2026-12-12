import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DATA_DIR_ENV,
  DATA_DIR_NAME,
  DataDirEscapeError,
  resolveBaseDir,
  resolveDataDir,
  V1_DATA_DIR_NAME
} from './data-dir.js'

// Platform-neutral absolute home: `resolve` makes it absolute on Windows too.
const HOME = resolve('/', 'home', 'user')

describe('resolveDataDir', () => {
  it('resolves the default data dir under the home directory', () => {
    expect(resolveBaseDir({}, HOME)).toBe(HOME)
    expect(resolveDataDir({}, HOME)).toBe(join(HOME, DATA_DIR_NAME))
  })

  it('honors an absolute DATA_DIR override', () => {
    const override = resolve('/', 'srv', 'mail')
    expect(resolveDataDir({ [DATA_DIR_ENV]: override }, HOME)).toBe(join(override, DATA_DIR_NAME))
  })

  it('resolves a relative DATA_DIR override inside the base dir', () => {
    expect(resolveBaseDir({ [DATA_DIR_ENV]: 'state/mail' }, HOME)).toBe(join(HOME, 'state', 'mail'))
    expect(resolveDataDir({ [DATA_DIR_ENV]: './state/../state/mail' }, HOME)).toBe(
      join(HOME, 'state', 'mail', DATA_DIR_NAME)
    )
  })

  it('rejects a relative DATA_DIR override that escapes the base dir', () => {
    // Native separators, so the traversal is real on POSIX and on Windows; a
    // backslash path is only a traversal where the platform treats it as one.
    const hostile = ['..', '../..', '../../etc', 'state/../../..', join('..', '..', 'windows')]
    if (process.platform === 'win32') hostile.push('..\\..\\windows')

    for (const value of hostile) {
      expect(() => resolveDataDir({ [DATA_DIR_ENV]: value }, HOME), value).toThrow(DataDirEscapeError)
    }
  })

  it('rejects a DATA_DIR override containing a NUL byte', () => {
    expect(() => resolveDataDir({ [DATA_DIR_ENV]: `${HOME}\0evil` }, HOME)).toThrow(DataDirEscapeError)
  })

  it('falls back to the default when DATA_DIR is empty or whitespace', () => {
    expect(resolveDataDir({ [DATA_DIR_ENV]: '' }, HOME)).toBe(join(HOME, DATA_DIR_NAME))
    expect(resolveDataDir({ [DATA_DIR_ENV]: '   ' }, HOME)).toBe(join(HOME, DATA_DIR_NAME))
    expect(resolveDataDir({ [DATA_DIR_ENV]: undefined }, HOME)).toBe(join(HOME, DATA_DIR_NAME))
  })

  it('uses .n24q02m/email as DATA_DIR_NAME and keeps .email as V1_DATA_DIR_NAME', () => {
    expect(DATA_DIR_NAME).toBe(join('.n24q02m', 'email'))
    expect(V1_DATA_DIR_NAME).toBe('.email')
  })

  it('honors N24Q02M_HOME and N24Q02M_USE_XDG when EMAIL_DATA_DIR is unset', () => {
    const customRoot = resolve('/', 'srv', 'n24q02m-state')
    const xdgRoot = resolve('/', 'srv', 'xdg-config')
    expect(resolveDataDir({ N24Q02M_HOME: customRoot }, HOME)).toBe(join(customRoot, 'email'))
    expect(resolveDataDir({ N24Q02M_USE_XDG: '1', XDG_CONFIG_HOME: xdgRoot }, HOME)).toBe(
      join(xdgRoot, 'n24q02m', 'email')
    )
    const explicitData = resolve('/', 'srv', 'mail')
    expect(resolveDataDir({ [DATA_DIR_ENV]: explicitData, N24Q02M_HOME: customRoot }, HOME)).toBe(
      join(explicitData, DATA_DIR_NAME)
    )
  })

  it('isolates named profiles under profiles/<profile> while keeping default at root', () => {
    const customRoot = resolve('/', 'srv', 'n24q02m-state')
    const xdgRoot = resolve('/', 'srv', 'xdg-config')
    const explicitData = resolve('/', 'srv', 'mail')

    expect(resolveDataDir({ EMAIL_PROFILE: 'work' }, HOME)).toBe(join(HOME, DATA_DIR_NAME, 'profiles', 'work'))
    expect(resolveDataDir({ N24Q02M_HOME: customRoot, EMAIL_PROFILE: 'work' }, HOME)).toBe(
      join(customRoot, 'email', 'profiles', 'work')
    )
    expect(resolveDataDir({ [DATA_DIR_ENV]: explicitData, EMAIL_PROFILE: 'work' }, HOME)).toBe(
      join(explicitData, DATA_DIR_NAME, 'profiles', 'work')
    )
    expect(resolveDataDir({ N24Q02M_USE_XDG: '1', XDG_CONFIG_HOME: xdgRoot, HULL_PROFILE: 'staging' }, HOME)).toBe(
      join(xdgRoot, 'n24q02m', 'email', 'profiles', 'staging')
    )
    expect(resolveDataDir({ EMAIL_PROFILE: 'work', HULL_PROFILE: 'staging' }, HOME)).toBe(
      join(HOME, DATA_DIR_NAME, 'profiles', 'work')
    )
    expect(resolveDataDir({ EMAIL_PROFILE: 'default' }, HOME)).toBe(join(HOME, DATA_DIR_NAME))
    expect(() => resolveDataDir({ EMAIL_PROFILE: '../escape' }, HOME)).toThrow(/Invalid profile/)
  })
})
