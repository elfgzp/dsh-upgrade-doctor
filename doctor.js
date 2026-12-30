import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, lstatSync, readdirSync, readlinkSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import semver from 'semver'

const run = promisify(execFile)
const official = new Set(
  [
    'attachment',
    'session-auto-resume',
    'subagent-acp',
    'subagent-codex',
    'user-questions',
    'webhook',
    'wecom',
  ].map((suffix) => '@deepseek-ai/dsh-' + suffix),
)

export function checkVersion(value) {
  if (typeof value !== 'string' || semver.valid(value) !== value) throw Error('Expected an exact DSH version')
  return value
}

export function incompatibility(pkg, target) {
  const engine = pkg.engines?.dsh
  const rules =
    engine !== undefined
      ? [['engines.dsh', engine]]
      : Object.entries(pkg.peerDependencies ?? {}).filter(([key]) => /^@deepseek-ai\/dsh(?:-|$)/.test(key))
  // This official bundle pins the runtime modules directly, without a peer range.
  if (pkg.name === '@deepseek-ai/dsh-session-auto-resume') {
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      if (name.startsWith('@deepseek-ai/dsh-')) rules.push([name, version])
    }
  }
  for (const [name, raw] of rules) {
    const range = typeof raw === 'string' ? raw.trim() : ''
    if (/^workspace:[*~^]$/.test(range)) continue
    const clean = range.replace(/^workspace:/, '')
    if (!clean || !semver.satisfies(target, clean, { includePrerelease: true })) {
      return name + ' requires ' + (range.slice(0, 128) || '(invalid range)')
    }
  }
  return null
}

export const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
export const manifest = (dir, name) => join(dir, 'node_modules', name, 'package.json')
export function stateRoot(profileDir, target) {
  return resolve(profileDir, '../..', 'upgrade-doctor', basename(profileDir), checkVersion(target))
}

export function inspect({ profileDir, current, target }) {
  checkVersion(current)
  checkVersion(target)
  const root = json(join(profileDir, 'package.json'))
  const compat = join(profileDir, 'compatibility.json')
  const exemptions = existsSync(compat) ? json(compat) : {}
  const deps = root.dependencies ?? {}
  const names = new Set([...Object.keys(deps), ...(root.dsh?.profile?.bundles ?? [])])
  const issues = [],
    exempted = [],
    builtins = [],
    undeclared = []
  for (const name of names) {
    if (typeof name !== 'string' || !/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/.test(name)) {
      throw Error('Invalid profile package name')
    }
    if (!Object.hasOwn(deps, name) && name.startsWith('@deepseek-ai/')) {
      builtins.push(name)
      continue
    }
    let pkg
    try {
      pkg = json(manifest(profileDir, name))
      if (typeof pkg.version !== 'string') throw Error()
    } catch {
      issues.push({ name, reason: 'Missing or unreadable package', fixable: false })
      continue
    }
    const reason = incompatibility(pkg, target)
    if (!reason) {
      if (
        pkg.engines?.dsh === undefined &&
        !Object.keys(pkg.peerDependencies ?? {}).some((k) => /^@deepseek-ai\/dsh(?:-|$)/.test(k))
      ) {
        undeclared.push(name)
      }
      continue
    }
    const allowed = exemptions[name + '@' + pkg.version]
    if (Array.isArray(allowed) && allowed.includes(target)) {
      exempted.push(name)
      continue
    }
    const fixable =
      official.has(name) &&
      pkg.name === name &&
      deps[name] === pkg.version &&
      semver.valid(pkg.version) === pkg.version &&
      semver.lt(pkg.version, target) &&
      !lstatSync(join(profileDir, 'node_modules', name)).isSymbolicLink()
    issues.push({ name, version: pkg.version, reason, fixable })
  }
  return { current, target, issues, builtins, exempted, undeclared, checked: names.size - builtins.length }
}

// Do not pass Electron, model keys, registry tokens or CLI arguments through the client.
export async function addPackages(cwd, specs, profileDir) {
  const runtime = resolve(profileDir, '../..', 'dsh-runtimes/dsh-primary-runtime/dependencies')
  const bin = join(runtime, 'pnpm/bin/pnpm.mjs')
  const node = join(runtime, process.platform === 'win32' ? 'node/node.exe' : 'node/bin/node')
  const managed = existsSync(bin) && existsSync(node)
  const env = { CI: 'true' }
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'TMP',
    'TEMP',
    'TMPDIR',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'PNPM_HOME',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const cmd = managed ? node : 'pnpm'
  const prefix = managed ? [bin] : []
  const options = { cwd, env, timeout: 120000, maxBuffer: 2 ** 20, windowsHide: true }
  try {
    const { stdout } = await run(cmd, [...prefix, '--version'], options)
    const metadata = join(profileDir, 'node_modules/.modules.yaml')
    const major =
      existsSync(metadata) &&
      readFileSync(metadata, 'utf8').match(/packageManager["']?:\s*["']?pnpm@(\d+)/)?.[1]
    if (major && stdout.trim().split('.')[0] !== major) throw Error('pnpm major mismatch')
    await run(
      cmd,
      [...prefix, 'add', '--ignore-scripts', '--prefer-offline', '--save-exact', ...specs],
      options,
    )
  } catch (error) {
    if (error.message === 'pnpm major mismatch') throw error
    const code = (error.stdout ?? '').match(/ERR_PNPM_[A-Z_]+/)?.[0]
    throw Error('pnpm add failed (' + (code || error.code || 'timeout') + ')')
  }
}

// A hoisted install can leave empty scope directories. Compare named files and links.
export function digest(path) {
  const hash = createHash('sha256')
  function visit(relative) {
    const file = join(path, relative)
    const st = lstatSync(file)
    if (st.isDirectory()) {
      for (const key of readdirSync(file).sort()) visit(join(relative, key))
    } else if (st.isSymbolicLink()) hash.update(JSON.stringify([relative, 'link', readlinkSync(file)]))
    else if (st.isFile()) hash.update(JSON.stringify([relative, 'file', st.size])).update(readFileSync(file))
    else throw Error('Unsupported profile file')
  }
  visit('')
  return hash.digest('hex')
}

export function fingerprint(dir) {
  const hash = createHash('sha256')
  for (const file of [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'compatibility.json',
    'cordis.patch.yml',
  ]) {
    const path = join(dir, file)
    hash.update(file).update(existsSync(path) ? readFileSync(path) : '(missing)')
  }
  const scope = join(dir, 'node_modules', '@deepseek-ai')
  if (existsSync(scope)) {
    for (const name of readdirSync(scope).sort()) {
      if (name.startsWith('dsh-')) hash.update(name).update(digest(join(scope, name)))
    }
  }
  return hash.digest('hex')
}

export function verifyPackage(dir, name, target) {
  const pkg = json(manifest(dir, name))
  if (pkg.name !== name || pkg.version !== target || incompatibility(pkg, target)) {
    throw Error('Package verification failed for ' + name)
  }
}

export function pending(profileDir, current) {
  const file = join(stateRoot(profileDir, current), 'plan.json')
  if (!existsSync(file)) return null
  const plan = json(file)
  return plan.target === current && plan.source === fingerprint(profileDir) ? plan : null
}

export async function prepare(options, install = addPackages) {
  const report = inspect(options)
  const { profileDir, current, target } = options
  if (semver.lt(target, current)) throw Error('Target is older than current DSH')
  const changes = report.issues
    .filter((x) => x.fixable)
    .map((x) => ({ name: x.name, from: x.version, to: target }))
  if (!changes.length) return { ...report, prepared: [], status: report.issues.length ? 'blocked' : 'clean' }
  const root = stateRoot(profileDir, target)
  const source = fingerprint(profileDir)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const planPath = join(root, 'plan.json')
  const previous = existsSync(planPath) ? json(planPath) : null
  const cached = /^fetch-[a-zA-Z0-9]+$/.test(previous?.folder) ? join(root, previous.folder) : null
  const result = {
    ...report,
    prepared: changes,
    status: changes.length === report.issues.length ? 'ready' : 'partial',
  }
  if (
    cached &&
    previous.source === source &&
    previous.target === target &&
    JSON.stringify(previous.prepared) === JSON.stringify(changes) &&
    changes.every(({ name }) => existsSync(manifest(cached, name)))
  ) {
    for (const { name } of changes) verifyPackage(cached, name, target)
    return result
  }
  const dir = await mkdtemp(join(root, 'fetch-'))
  try {
    // This installation is isolated. No profile patch, private package or repository URL is copied.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'doctor-candidate', private: true }))
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n',
    )
    await install(
      dir,
      changes.map((x) => x.name + '@' + target),
      profileDir,
    )
    for (const { name } of changes) verifyPackage(dir, name, target)
    if (fingerprint(profileDir) !== source) throw Error('Profile changed during preparation')
    const plan = { ...result, source, folder: basename(dir) }
    const file = join(root, basename(dir) + '.json')
    await writeFile(file, JSON.stringify(plan, null, 2), { mode: 0o600 })
    await rename(file, planPath)
    if (cached && cached !== dir) await rm(cached, { recursive: true, force: true }).catch(() => {})
    return result
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}
