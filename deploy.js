import { execFile } from 'node:child_process'
import { sourcePath } from './candidate.js'
import { promisify, isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import {
  constants,
  cpSync,
  readFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import {
  addPackages,
  digest,
  fingerprint,
  incompatibility,
  inspect,
  json,
  manifest,
  stateRoot,
  verifyPackage,
} from './doctor.js'

const run = promisify(execFile)
const files = ['package.json', 'pnpm-lock.yaml', 'node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml']
const managed = /^node_modules\/(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/
const officialPath = /^node_modules\/@deepseek-ai\/dsh-[a-z0-9-]+$/
const copy = (from, to) =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })

export function checkDump({ stdout, stderr }, required) {
  if (
    !stdout.trim() ||
    /skipping (?:profile )?bundle|disabling (?:profile )?plugin|incompatible with dsh|did not activate/i.test(
      stderr,
    )
  ) {
    throw Error('Target runtime skipped or disabled plugins')
  }
  const entries = new Set([...stdout.matchAll(/^\s*(?:- )?name:\s*['"]?([^\s'"]+)/gm)].map((m) => m[1]))
  for (const name of required) if (!entries.has(name)) throw Error('Missing target plugin row: ' + name)
  return { warnings: stderr.split('\n').filter((s) => s.trim()).length }
}

export async function probeProfile(dir, runtime) {
  // The launcher reserves "desktop". Give the candidate a disposable launcher home.
  const home = mkdtempSync(join(tmpdir(), 'dsh-doctor-'))
  try {
    const trial = join(home, 'profiles', 'rehearsal')
    mkdirSync(trial, { recursive: true, mode: 0o700 })
    for (const f of ['package.json', 'cordis.patch.yml', 'compatibility.json']) {
      if (existsSync(join(dir, f))) copy(join(dir, f), join(trial, f))
    }
    symlinkSync(join(dir, 'node_modules'), join(trial, 'node_modules'), 'junction')
    const env = { ...process.env, DSH_HOME: home }
    delete env.DSH_PROFILE_DIR
    delete env.DSH_PROFILE
    const output = await run(runtime, ['--profile', 'rehearsal', '--dump-config'], {
      env,
      cwd: home,
      timeout: 60000,
      maxBuffer: 32 * 1024 * 1024,
    }).catch(() => {
      throw Error('Target runtime failed --dump-config')
    })
    return output
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function dumpConfig(dir, required, runtime, repairs = []) {
  const output = await probeProfile(dir, runtime)
  if (repairs.length) {
    const rows = parse(output.stdout, { logLevel: 'error' })
    for (const { name, entry } of repairs) {
      if (
        output.stderr.includes('[' + name + '] patch:') ||
        (entry &&
          (!Array.isArray(rows) || rows.filter((row) => row.id === entry && row.name === name).length !== 1))
      )
        throw Error('AI repair did not restore plugin row: ' + name)
    }
  }
  return checkDump(output, required)
}

function packages(dir) {
  const names = new Set()
  for (const name of readdirSync(join(dir, 'node_modules'))) {
    if (name.startsWith('.')) continue
    if (name.startsWith('@')) {
      for (const key of readdirSync(join(dir, 'node_modules', name))) names.add(name + '/' + key)
    } else names.add(name)
  }
  return names
}

function compareLocks(src, trial, paths) {
  const allowed = new Set(paths.map((path) => path.slice('node_modules/'.length)))
  function unaffected(path, base) {
    const data = parse(readFileSync(path, 'utf8'))
    for (const deps of [
      data.importers?.['.']?.dependencies,
      data.hoistedLocations,
      data.packages,
      data.snapshots,
    ]) {
      if (!deps) continue
      for (const key of Object.keys(deps)) {
        if (allowed.has(key) || [...allowed].some((name) => key.startsWith(name + '@'))) delete deps[key]
      }
    }
    delete data.prunedAt // pnpm updates this timestamp on every add.
    if (data.hoistedLocations) for (const locations of Object.values(data.hoistedLocations)) locations.sort()
    // pnpm encodes resolved peers inside the key of each consumer snapshot.
    // Normalize only the exact peer versions being changed, keeping its own version.
    for (const item of Object.values(data.snapshots ?? {})) {
      for (const deps of [item.dependencies, item.optionalDependencies]) {
        if (!deps) continue
        for (const name of allowed) {
          if (!deps[name]) continue
          const version = json(manifest(base, name)).version
          if (deps[name] === version || deps[name].startsWith(version + '('))
            deps[name] = '<peer>' + deps[name].slice(version.length)
        }
      }
    }
    // pnpm 12 records versioned package IDs while waiting for skill approval.
    // Preserve every pending entry. Only its independently verified version may move.
    if (Array.isArray(data.pendingSkills)) {
      const ids = new Map([...allowed].map((name) => [name + '@' + json(manifest(base, name)).version, name]))
      data.pendingSkills = data.pendingSkills.map((id) => (ids.has(id) ? { pending: ids.get(id) } : id))
    }
    let encoded = JSON.stringify(data)
    for (const name of allowed) {
      const version = json(manifest(base, name)).version
      encoded = encoded
        .replaceAll('(' + name + '@' + version + ')', '(' + name + '@<peer>)')
        .replaceAll('(' + name + '@' + version + '(', '(' + name + '@<peer>(')
    }
    return JSON.parse(encoded)
  }
  for (const file of files.slice(1)) {
    const before = join(src, file),
      after = join(trial, file)
    if (!existsSync(before) && !existsSync(after)) continue
    if (
      !existsSync(before) ||
      !existsSync(after) ||
      !isDeepStrictEqual(unaffected(before, src), unaffected(after, trial))
    ) {
      throw Error('Changed unrelated lock or store metadata: ' + file)
    }
  }
}

function changedFiles(src, trial, stage, plan) {
  const expected = json(join(src, 'package.json'))
  for (const { name, to } of plan.prepared) {
    verifyPackage(trial, name, to)
    expected.dependencies[name] = to
  }
  if (!isDeepStrictEqual(expected, json(join(trial, 'package.json'))))
    throw Error('pnpm changed unrelated dependencies')
  const paths = []
  for (const name of new Set([...packages(src), ...packages(trial)])) {
    const file = 'node_modules/' + name
    const before = join(src, file),
      after = join(trial, file)
    if (!existsSync(before) || !existsSync(after))
      throw Error('Unexpected package addition or removal: ' + name)
    if (digest(before) === digest(after)) continue
    if (
      !officialPath.test(file) ||
      !existsSync(manifest(stage, name)) ||
      lstatSync(before).isSymbolicLink() ||
      lstatSync(after).isSymbolicLink() ||
      json(manifest(trial, name)).version !== plan.target ||
      digest(join(stage, file)) !== digest(after)
    )
      throw Error('Changed unrelated or unverified dependency: ' + name)
    paths.push(file)
  }
  compareLocks(src, trial, paths)
  for (const f of files) {
    const before = join(src, f),
      after = join(trial, f)
    if (!existsSync(before) && !existsSync(after)) continue
    if (!lstatSync(before).isFile() || !lstatSync(after).isFile()) throw Error('Unexpected metadata layout')
    if (digest(before) !== digest(after)) paths.push(f)
  }
  return paths
}

// Exchange only validated package directories and lock metadata on the same filesystem.
// A synchronous failure reverses the completed moves, in reverse order.
function exchange(dir, other, backup, entries) {
  const moved = []
  try {
    for (const { file, before } of entries) {
      if (!files.includes(file) && !managed.test(file)) throw Error('Invalid backup entry')
      const live = join(dir, file),
        old = join(backup, file)
      if (digest(live) !== before) throw Error('Profile changed: ' + file)
      mkdirSync(dirname(old), { mode: 0o700, recursive: true })
      renameSync(live, old)
      moved.push([old, live])
      renameSync(join(other, file), live)
      moved.push([live, join(other, file)])
    }
  } catch (err) {
    for (const [src, dst] of moved.reverse()) renameSync(src, dst)
    throw err
  }
}

function locked(profileDir, work) {
  const lock = resolve(profileDir, '../..', 'upgrade-doctor', '.applying')
  if (existsSync(lock)) {
    const pid = json(lock).pid
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid upgrade lock')
    try {
      process.kill(pid, 0)
      throw Error('Another upgrade is running')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
    rmSync(lock)
  }
  writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 })
  return Promise.resolve()
    .then(work)
    .finally(() => rmSync(lock, { force: true }))
}

export async function rehearse({
  profileDir,
  current,
  target,
  runtime,
  apply = false,
  install = addPackages,
  dump = dumpConfig,
}) {
  if (apply && current !== target) throw Error('Upgrade the installed runtime before applying')
  const root = stateRoot(profileDir, target)
  const plan = json(join(root, 'plan.json'))
  const repairs = plan.repairs ?? []
  if (
    plan.target !== target ||
    !Array.isArray(plan.prepared) ||
    (!plan.prepared.length && !repairs.length) ||
    (plan.prepared.length && !/^fetch-[a-zA-Z0-9]+$/.test(plan.folder))
  )
    throw Error('Invalid repair plan')
  if (plan.status !== 'ready') throw Error('Resolve outstanding plugin issues before applying')
  const issues = inspect({ profileDir, current, target }).issues
  if (issues.some((i) => !i.fixable && !repairs.some((r) => r.status === 'ready' && r.name === i.name)))
    throw Error('Unresolved plugin issue')
  const expected = issues.filter((i) => i.fixable).map((i) => ({ name: i.name, from: i.version, to: target }))
  if (fingerprint(profileDir) !== plan.source || !isDeepStrictEqual(expected, plan.prepared))
    throw Error('Profile changed, run prepare again')
  const stage = join(root, plan.folder || 'unused')
  const backup = join(root, 'backup')
  if (apply && existsSync(backup)) throw Error('Existing backup, refusing overwrite')
  return locked(profileDir, async () => {
    // Same depth as profiles/<name> preserves paths relative to DSH_HOME.
    const trial = mkdtempSync(resolve(profileDir, '../..', 'upgrade-doctor', 'trial-'))
    try {
      for (const f of [
        'package.json',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'node_modules',
        '.npmrc',
        'cordis.patch.yml',
        'compatibility.json',
      ]) {
        const path = join(profileDir, f)
        if (!existsSync(path)) continue
        if (lstatSync(path).isSymbolicLink()) throw Error('Linked profile roots are unsupported')
        copy(path, join(trial, f))
      }
      const bundles = json(join(trial, 'package.json')).dsh?.profile?.bundles ?? []
      const specs = expected.map((x) => x.name + '@' + target)
      if (specs.length) await install(trial, specs, profileDir)
      const paths = changedFiles(profileDir, trial, stage, plan)
      const deps = json(join(profileDir, 'package.json')).dependencies
      for (const repair of repairs) {
        const file = 'node_modules/' + repair.name
        if (
          repair.status !== 'ready' ||
          !Object.hasOwn(deps, repair.name) ||
          !managed.test(file) ||
          officialPath.test(file) ||
          !/^repair-[a-zA-Z0-9]+$/.test(repair.folder) ||
          !repair.files?.length ||
          paths.includes(file)
        )
          throw Error('Invalid AI repair plan')
        const candidate = join(root, repair.folder, 'candidate')
        const path = join(trial, file)
        if (
          lstatSync(path).isSymbolicLink() ||
          digest(path) !== repair.before ||
          digest(join(profileDir, file)) !== repair.before ||
          digest(candidate) !== repair.after
        )
          throw Error('Plugin or repair changed, run repair again')
        for (const relative of repair.files) copy(sourcePath(candidate, relative), sourcePath(path, relative))
        if (incompatibility(json(join(path, 'package.json')), target))
          throw Error('AI repair still incompatible')
        paths.push(file)
      }
      const required = [...expected, ...repairs].filter((x) => bundles.includes(x.name)).map((x) => x.name)
      const entries = paths.map((file) => ({
        file,
        before: digest(join(profileDir, file)),
        after: digest(join(trial, file)),
      }))
      const result = await dump(trial, required, runtime, repairs)
      if (
        fingerprint(profileDir) !== plan.source ||
        entries.some((e) => digest(join(trial, e.file)) !== e.after)
      )
        throw Error('Profile changed during verification')
      if (apply) {
        mkdirSync(backup, { mode: 0o700 })
        writeFileSync(join(backup, 'journal.json'), JSON.stringify(entries), { mode: 0o600 })
        exchange(profileDir, trial, backup, entries)
      }
      return {
        target,
        status: apply ? 'applied' : 'verified',
        ...result,
        confirmedRows: required,
        changed: paths,
      }
    } finally {
      rmSync(trial, { recursive: true, force: true })
    }
  })
}

export async function rollback({ profileDir, target }) {
  const root = stateRoot(profileDir, target)
  const backup = join(root, 'backup')
  return locked(profileDir, async () => {
    const entries = json(join(backup, 'journal.json'))
    const pending = []
    for (const { file, before, after } of entries) {
      if (!files.includes(file) && !managed.test(file)) throw Error('Invalid backup entry')
      const live = join(profileDir, file),
        old = join(backup, file)
      const active = existsSync(live) ? digest(live) : null
      if (active === before && !existsSync(old)) continue
      if ((active !== null && active !== after) || !existsSync(old) || digest(old) !== before)
        throw Error('Profile or backup changed')
      pending.push({ file, live, old, active })
    }
    // Each completed restore also survives a second interruption.
    const replaced = mkdtempSync(join(root, 'replaced-'))
    for (const { file, live, old, active } of pending.reverse()) {
      if (active !== null) {
        if (digest(live) !== active) throw Error('Profile changed during rollback')
        mkdirSync(dirname(join(replaced, file)), { recursive: true, mode: 0o700 })
        renameSync(live, join(replaced, file))
      } else if (existsSync(live)) throw Error('Profile changed during rollback')
      renameSync(old, live)
    }
    renameSync(backup, join(replaced, 'journal'))
    return { status: 'rolled back', target }
  })
}
