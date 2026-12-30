#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { inspect, prepare, checkVersion } from './doctor.js'
import { rehearse, rollback } from './deploy.js'

const help = `dsh-upgrade-doctor <check|prepare|verify|apply|rollback> --target VERSION
  --profile NAME   default desktop, under DSH_HOME or ~/.dsh
  --current VER    only for check and prepare, e.g. for an offline copy
  --runtime PATH   target CLI for verify, or installed CLI outside macOS Desktop
  --json           machine-readable output
check only reads manifests. prepare stages compatible official packages.
verify runs the target launcher in an isolated home. After updating and quitting
DSH, apply repeats verification and activates the staged plan. rollback restores
the saved files. Exit 2 means conflicts, 1 means an error.`

function installed(profile) {
  if (profile !== 'desktop') return 'dsh'
  if (process.platform === 'darwin') {
    for (const dir of ['/Applications', resolve(homedir(), 'Applications')]) {
      const binary = resolve(dir, 'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
      if (existsSync(binary)) return binary
    }
  }
  throw Error('Cannot find Desktop runtime. Specify its installed --runtime path.')
}

function version(runtime) {
  try {
    return checkVersion(
      execFileSync(runtime, ['--version'], {
        encoding: 'utf8',
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    )
  } catch {
    throw Error('Could not read DSH runtime version')
  }
}

async function main() {
  const { positionals, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: 'string', default: 'desktop' },
      current: { type: 'string' },
      target: { type: 'string' },
      runtime: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (v.help) return console.log(help)
  const [command] = positionals
  if (positionals.length !== 1 || !['check', 'prepare', 'verify', 'apply', 'rollback'].includes(command))
    throw Error(help)
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(v.profile)) throw Error('Invalid profile name')
  if (v.current && !['check', 'prepare'].includes(command))
    throw Error('Cannot override current runtime for this operation')
  const profileDir = resolve(process.env.DSH_HOME || resolve(homedir(), '.dsh'), 'profiles', v.profile)
  const target = checkVersion(v.target)
  const opts = { profileDir, target }
  if (command === 'apply' && v.runtime && v.profile === 'desktop' && process.platform === 'darwin') {
    throw Error('Use verify to test a downloaded Desktop runtime')
  }
  let report
  if (command === 'rollback') report = await rollback(opts)
  else {
    opts.runtime = v.runtime || (!v.current && installed(v.profile))
    opts.current = v.current || version(opts.runtime)
    if (command === 'check') report = inspect(opts)
    if (command === 'prepare') report = await prepare(opts)
    if (command === 'verify' || command === 'apply') {
      if (opts.current !== target) throw Error('The selected runtime does not match --target')
      report = await rehearse({ ...opts, apply: command === 'apply' })
    }
  }
  if (v.json) console.log(JSON.stringify(report, null, 2))
  else if (report.issues) {
    console.log(
      report.current +
        ' → ' +
        target +
        ' · ' +
        report.checked +
        ' packages · ' +
        report.undeclared.length +
        ' undeclared · ' +
        report.exempted.length +
        ' exempted',
    )
    for (const issue of report.issues)
      console.log(issue.fixable ? '[official]' : '[manual]', issue.name, issue.reason)
    console.log(
      report.status || (report.issues.length ? 'conflicts' : 'no declared conflicts'),
      report.prepared ? report.prepared.length + ' staged' : '',
    )
  } else {
    console.log(report.status, target)
    if (report.confirmedRows)
      console.log(
        'Confirmed bundle rows',
        report.confirmedRows.join(', '),
        '· launcher warnings',
        report.warnings,
      )
  }
  if ((command === 'check' && report.issues.length) || ['partial', 'blocked'].includes(report.status))
    process.exitCode = 2
}

main().catch((error) => {
  console.error(
    'dsh-upgrade-doctor:',
    error.code === 'ENOENT' ? 'Profile, plan or backup missing' : error.message,
  )
  process.exitCode = 1
})
