#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { inspect, checkVersion } from './doctor.js'
import { configure, prepareUpgrade, settings } from './repair.js'
import { rehearse, rollback } from './deploy.js'

const help = `dsh-upgrade-doctor <check|prepare|repair|verify|apply|rollback> --target VERSION
  --profile NAME   default desktop, under DSH_HOME or ~/.dsh
  --current VER    only for check and prepare, e.g. for an offline copy
  --runtime PATH   target CLI for verify, or installed CLI outside macOS Desktop
  --json           machine-readable output
  repair           launch isolated LLM sessions for failed public plugins
  --name PACKAGE   limit repair to an installed package
  --reason TEXT    describe another observed failure for --name
  --test-file FILE run your acceptance test against that candidate
  --headless PATH  use this DSH CLI to start the headless LLM
  --fork           create or reuse a personal fork on validation failure
  --publish        push verified edits to a new personal branch (implies --fork)
  --force          request another session even if there is a cached result
  configure --ai [--fork] [--publish] [--headless PATH] to enable automatic repair
  configure --off  disable automatic AI sessions, forks and publication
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
      ai: { type: 'boolean' },
      off: { type: 'boolean' },
      fork: { type: 'boolean' },
      publish: { type: 'boolean' },
      force: { type: 'boolean' },
      name: { type: 'string' },
      reason: { type: 'string' },
      headless: { type: 'string' },
      'test-file': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (v.help) return console.log(help)
  const [command] = positionals
  if (
    positionals.length !== 1 ||
    !['check', 'prepare', 'verify', 'apply', 'rollback', 'configure', 'repair'].includes(command)
  )
    throw Error(help)
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(v.profile)) throw Error('Invalid profile name')
  if (v.current && !['check', 'prepare'].includes(command))
    throw Error('Cannot override current runtime for this operation')
  const profileDir = resolve(process.env.DSH_HOME || resolve(homedir(), '.dsh'), 'profiles', v.profile)
  if (command === 'configure') {
    if (!!v.ai === !!v.off) throw Error('Choose --ai or --off')
    const policy = v.off
      ? { ai: false }
      : {
          ai: true,
          fork: !!(v.fork || v.publish),
          publish: !!v.publish,
          ...(v.headless ? { headless: resolve(v.headless) } : {}),
        }
    if (!existsSync(resolve(profileDir, 'package.json'))) throw Error('Profile missing')
    configure(profileDir, policy)
    console.log(JSON.stringify(policy))
    return
  }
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
    if (command === 'prepare') report = await prepareUpgrade(opts)
    if (command === 'repair') {
      if ((v.reason || v['test-file']) && !v.name) throw Error('Use --name with --reason or --test-file')
      const policy = { ...settings(profileDir), ai: true }
      if (v.headless) policy.headless = resolve(v.headless)
      if (v.fork || v.publish) policy.fork = true
      if (v.publish) policy.publish = true
      report = await prepareUpgrade({
        ...opts,
        name: v.name,
        reason: v.reason,
        testFile: v['test-file'] && resolve(v['test-file']),
        force: v.force,
        publishLocal: v.publish,
        policy,
      })
    }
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
      if (!report.repairs?.some((r) => r.name === issue.name))
        console.log(issue.fixable ? '[official]' : '[manual]', issue.name, issue.reason)
    for (const repair of report.repairs ?? [])
      console.log(
        '[AI]',
        repair.name,
        repair.status,
        repair.sessions.join(', '),
        repair.url ?? repair.branch ?? '',
        repair.failedAt ?? '',
        repair.publication ?? '',
      )
    if (report.probeFailed) console.log('Runtime probe failed. Check the selected --runtime.')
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
