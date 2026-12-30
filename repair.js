import { parse } from 'yaml'
import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { prepare, json, stateRoot, fingerprint, digest } from './doctor.js'
import { probeProfile } from './deploy.js'
import { askSession } from './session.js'
import { githubSource, publicSource, forkSource, publishFix } from './github.js'
import { pickSources, applyProposal, sourcePath, validateCandidate, proposalPrompt } from './candidate.js'
export { applyProposal } from './candidate.js'

export function patchIssues(stderr) {
  const issues = new Map()
  for (const m of stderr.matchAll(/\[([@\w./-]+)\] patch: entry "([\w.-]+)" not found/g)) {
    issues.set(m[1], {
      name: m[1],
      entry: m[2],
      reason: 'Bundle patch: entry "' + m[2] + '" not found',
      fixable: false,
    })
  }
  return [...issues.values()]
}
function atomic(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
  renameSync(temp, file)
}
const policyFile = (profileDir) => join(dirname(stateRoot(profileDir, '0.0.0')), 'policy.json')
export function configure(profileDir, policy) {
  atomic(policyFile(profileDir), policy)
}
export function settings(profileDir) {
  const file = policyFile(profileDir)
  return existsSync(file) ? json(file) : {}
}

function sourceRef(spec, pkg, profileDir, repo) {
  const lock = join(profileDir, 'pnpm-lock.yaml')
  if (existsSync(lock)) {
    const resolved = parse(readFileSync(lock, 'utf8'))?.importers?.['.']?.dependencies?.[pkg.name]?.version
    const m = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/([a-f0-9]{40})(?:\(|$)/i.exec(
      resolved || '',
    )
    if (m && m[1].toLowerCase() === repo.toLowerCase()) return m[2]
  }
  const ref = spec.match(/#([0-9a-f]{40})$/i)?.[1] || pkg.gitHead
  return typeof ref === 'string' && /^[0-9a-f]{40}$/i.test(ref) ? ref : undefined
}

function assertMatched(edited, installed, files) {
  for (const file of edited) {
    if (readFileSync(sourcePath(installed, file), 'utf8') !== files[file])
      throw Error('Public source differs from installed files')
  }
}

const defaults = {
  diagnose: async ({ profileDir, runtime }) => (await probeProfile(profileDir, runtime)).stderr,
  checkout: publicSource,
  fork: forkSource,
  publish: publishFix,
  ask: askSession,
  validate: validateCandidate,
}

// An initial proposal never writes to GitHub. A failed proposal gets one fresh
// session in the owner's own fork. Model output is always treated as data.
async function repairOne(opts, issue, api, root) {
  const { profileDir, target, policy, runtime } = opts
  const { name, entry } = issue
  const record = { name, entry, status: 'manual', sessions: [], files: [] }
  const spec = json(join(profileDir, 'package.json')).dependencies?.[name]
  const installed = join(profileDir, 'node_modules', name)
  if (!spec || !existsSync(join(installed, 'package.json')) || lstatSync(installed).isSymbolicLink())
    return record
  const pkg = json(join(installed, 'package.json'))
  const repo = githubSource(spec, pkg)
  if (
    !repo ||
    pkg.name !== name ||
    pkg.private ||
    pkg.repository?.directory ||
    name.startsWith('@deepseek-ai/')
  )
    return record
  const source = { repo, name, version: pkg.version, target, ref: sourceRef(spec, pkg, profileDir, repo) }
  const work = mkdtempSync(join(root, 'repair-'))
  const before = digest(installed)
  const reason = [issue.reason, opts.name === name ? opts.reason : ''].filter(Boolean).join('. ')
  let stage = 'checkout',
    failure = ''
  for (const fallback of [false, true]) {
    if (fallback && !policy.fork) break
    try {
      const dir = join(work, fallback ? 'source' : 'local')
      stage = fallback ? 'fork' : 'checkout'
      const origin = await (fallback ? api.fork : api.checkout)({ ...source, dir })
      if (fallback)
        Object.assign(record, { repo: origin.repo, branch: origin.branch, created: origin.created })
      const files = pickSources(dir, fallback)
      if (!Object.keys(files).length) throw Error('No public sources')
      const prompt = proposalPrompt({ name, target, reason, entry, files, fallback, failed: failure })
      stage = 'session'
      const { sessionId, text } = await api.ask({
        prompt,
        cli: policy.headless,
        workspaceRoot: join(dirname(root), 'workspaces'),
      })
      record.sessions.push(sessionId)
      stage = 'edits'
      const changed = applyProposal(dir, files, text, target)
      stage = 'validation'
      const proof = await api.validate({
        dir,
        files: changed,
        name,
        target,
        entry,
        runtime,
        testFile: opts.testFile,
      })
      if (proof) record.proof = proof
      stage = 'alignment'
      assertMatched(changed, installed, files)
      if (digest(installed) !== before) throw Error('Plugin changed')
      const output = join(work, 'candidate')
      mkdirSync(output, { recursive: true, mode: 0o700 })
      for (const file of changed) {
        const dest = join(output, file)
        mkdirSync(dirname(dest), { recursive: true })
        cpSync(sourcePath(dir, file), dest)
      }
      Object.assign(record, {
        status: 'ready',
        files: changed,
        before,
        after: digest(output),
        folder: basename(work),
        base: origin.base,
      })
      delete record.failedAt
      if (policy.publish && (fallback || opts.publishLocal) && (!proof || proof.publishable)) {
        try {
          let fork = origin,
            gitDir = dir
          if (!fallback) {
            gitDir = join(work, 'branch')
            fork = await api.fork({ ...source, ref: origin.base, dir: gitDir })
            assertMatched(changed, gitDir, files)
            for (const file of changed) cpSync(sourcePath(dir, file), sourcePath(gitDir, file))
            Object.assign(record, { repo: fork.repo, branch: fork.branch, created: fork.created })
          }
          const published = await api.publish({ dir: gitDir, fork, files: changed, target })
          Object.assign(record, { url: published.url, spec: published.spec })
        } catch {
          record.publication = 'failed'
        }
      }
      return record
    } catch (error) {
      // Session availability and account failures are not code failures.
      if (
        stage === 'session' &&
        typeof error?.sessionId === 'string' &&
        /^session-[A-Za-z0-9_-]{1,120}$/.test(error.sessionId)
      )
        record.sessions.push(error.sessionId)
      record.status = 'failed'
      record.failedAt = stage
      failure =
        stage === 'validation'
          ? 'Candidate did not pass the launcher or acceptance checks.'
          : 'Proposal was not applicable to the existing public files.'
      if (!['edits', 'validation', 'alignment'].includes(stage)) break
    }
  }
  record.folder = basename(work)
  return record
}

export async function prepareUpgrade(options, overrides = {}) {
  const { profileDir, target } = options
  const policy = options.policy ?? settings(profileDir)
  const root = stateRoot(profileDir, target)
  const planPath = join(root, 'plan.json')
  const prior = existsSync(planPath) ? json(planPath) : {}
  const report = await prepare(options, overrides.install)
  if (!policy.ai) return report
  const api = { ...defaults, ...overrides }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const plan = existsSync(planPath) ? json(planPath) : {}
  const source = fingerprint(profileDir)
  const names = new Set(Object.keys(json(join(profileDir, 'package.json')).dependencies ?? {}))
  const problems = new Map(report.issues.filter((i) => !i.fixable).map((i) => [i.name, i]))
  try {
    const stderr = await api.diagnose(options)
    for (const issue of patchIssues(stderr))
      if (names.has(issue.name) && !report.prepared.some((x) => x.name === issue.name))
        problems.set(issue.name, issue)
  } catch {
    report.probeFailed = true
  }
  if (options.name) {
    if (!names.has(options.name)) throw Error('Expected an installed package')
    if (!problems.has(options.name) && options.reason)
      problems.set(options.name, { name: options.name, reason: 'User-reported failure', fixable: false })
  }
  if (!problems.size) return report
  const repairs = []
  let budget = 3
  for (const issue of problems.values()) {
    const previous =
      prior.target === target &&
      prior.repairs?.find((item) => item.name === issue.name && item.entry === issue.entry)
    if (
      !options.force &&
      previous?.status === 'ready' &&
      digest(join(profileDir, 'node_modules', issue.name)) === previous.before &&
      /^repair-[a-zA-Z0-9]+$/.test(previous.folder) &&
      existsSync(join(root, previous.folder, 'candidate')) &&
      digest(join(root, previous.folder, 'candidate')) === previous.after
    ) {
      const installed = join(profileDir, 'node_modules', issue.name)
      const spec = json(join(profileDir, 'package.json')).dependencies?.[issue.name]
      const pkg = json(join(installed, 'package.json'))
      const repo = githubSource(spec, pkg)
      const ref = repo && sourceRef(spec, pkg, profileDir, repo)
      if (
        prior.source !== source &&
        (!repo ||
          pkg.private ||
          !ref ||
          previous.base !== ref ||
          !previous.spec?.startsWith('github:' + repo + '#'))
      ) {
        repairs.push({ name: issue.name, status: 'manual', sessions: [], files: [] })
      } else repairs.push(previous)
    } else if ((options.name && options.name !== issue.name) || budget <= 0) {
      repairs.push({ name: issue.name, status: 'manual', sessions: [], files: [] })
    } else {
      const record = await repairOne({ ...options, policy }, issue, api, root)
      if (record.status !== 'manual') budget--
      repairs.push(record)
    }
    if (!report.issues.some((x) => x.name === issue.name)) report.issues.push(issue)
  }
  if (fingerprint(profileDir) !== source) throw Error('Profile changed, regenerate the repair plan')
  report.repairs = repairs
  const ready = repairs.filter((r) => r.status === 'ready').length
  report.status = ready === repairs.length ? 'ready' : report.prepared.length + ready ? 'partial' : 'blocked'
  atomic(planPath, { ...report, source, folder: report.prepared.length ? plan.folder : null })
  return report
}
