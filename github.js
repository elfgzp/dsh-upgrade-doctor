import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual, promisify } from 'node:util'
import semver from 'semver'

const execute = promisify(execFile)
const ownerPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i
const sha = /^[\da-f]{40}$/i
const branchPrefix = 'dsh-fix/'
const validRepo = (value) => {
  if (typeof value !== 'string') return false
  const [login, repo, ...rest] = value.split('/')
  return (
    rest.length === 0 &&
    ownerPattern.test(login) &&
    !!repo &&
    /^[\w-][\w.-]{0,99}$/.test(repo) &&
    !repo.includes('..')
  )
}
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

function githubURL(value) {
  if (typeof value !== 'string') return null
  const m =
    /^(?:github:|git@github\.com:|(?:git\+)?(?:https:\/\/|ssh:\/\/git@)github\.com\/)([^/#\s]+\/[^/#\s]+?)(?:\.git)?(?:#[\w./-]+)?$/i.exec(
      value,
    )
  return m && validRepo(m[1]) ? m[1] : null
}

export function githubSource(spec, pkg) {
  if (typeof spec !== 'string') return null
  const direct = githubURL(spec)
  if (direct) return direct
  // Never infer publication permission for a private, local, aliased or non-GitHub origin.
  if (!/^[~^]?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(spec) || !semver.validRange(spec)) return null
  if (pkg?.private === true) return null
  const source = pkg?.repository
  return githubURL(typeof source === 'string' ? source : source?.url)
}

function commands(dir, run) {
  const env = { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' }
  if (process.platform === 'darwin')
    env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':')
  // The caller may itself be running inside another Git worktree.
  for (const key of Object.keys(env))
    if (key.startsWith('GIT_') && key !== 'GIT_TERMINAL_PROMPT') delete env[key]
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'https',
  })
  async function call(cmd, args) {
    const result = await run(cmd, args, {
      cwd: dir,
      env,
      timeout: 120000,
      maxBuffer: 2 ** 20,
      windowsHide: true,
    })
    return typeof result === 'string' ? result : result.stdout
  }
  async function api(path, optional = false) {
    try {
      return JSON.parse(await call('gh', ['api', path]))
    } catch (e) {
      if (optional && /HTTP 404\b/.test(e.stderr || e.message)) return null
      throw Error('Could not verify GitHub metadata for ' + path)
    }
  }
  return {
    api,
    git: async (...args) =>
      (await call('git', ['-c', 'core.hooksPath=' + env.GIT_CONFIG_GLOBAL, ...args])).trim(),
    fork: (repo) =>
      call('gh', ['repo', 'fork', 'https://github.com/' + repo, '--clone=false', '--remote=false']),
  }
}

async function account(api) {
  const user = await api('user')
  if (user.type !== 'User' || !ownerPattern.test(user.login) || !Number.isSafeInteger(user.id))
    throw Error('Expected a personal GitHub account')
  return user
}

function confirmPublic(data, repo) {
  if (
    !data ||
    data.private !== false ||
    data.visibility !== 'public' ||
    !same(data.full_name, repo) ||
    !same(data.owner?.login, repo.split('/')[0])
  )
    throw Error('Expected the exact public GitHub repository')
}

function confirmDestination(data, repo, source) {
  confirmPublic(data, repo)
  if (data.owner.type !== 'User' || !data.permissions?.push || data.archived || data.disabled)
    throw Error('GitHub destination is not a writable personal repository')
  if (
    !same(repo, source) &&
    (!data.fork || !(same(data.parent?.full_name, source) || same(data.source?.full_name, source)))
  ) {
    throw Error('Refusing a repository with an unrelated upstream')
  }
}

async function fetchBase(git, repo, version, ref) {
  const url = 'https://github.com/' + repo + '.git'
  let selected = ref
  if (!selected) {
    const tags = ['refs/tags/v' + version, 'refs/tags/' + version]
    const available = (await git('ls-remote', '--tags', '--refs', url, ...tags))
      .split('\n')
      .map((s) => s.split('\t')[1])
    selected = tags.find((tag) => available.includes(tag)) || 'HEAD'
  }
  await git('fetch', '--no-recurse-submodules', '--no-tags', '--depth=1', url, selected)
  const base = await git('rev-parse', 'FETCH_HEAD^{commit}')
  if (!sha.test(base) || (ref && !same(base, ref))) throw Error('Unexpected upstream revision')
  return base
}

// Inspect only the public tree. No account lookup, package scripts, submodules or remote writes.
export async function publicSource({ repo, dir, name, version, ref }, run = execute) {
  if (
    !validRepo(repo) ||
    !name ||
    !semver.valid(version) ||
    (ref != null && (typeof ref !== 'string' || !sha.test(ref)))
  )
    throw Error('Invalid GitHub source or revision')
  dir = resolve(dir)
  if (existsSync(dir)) throw Error('Source directory already exists')
  mkdirSync(dir, { mode: 0o700 })
  const { api, git } = commands(dir, run)
  confirmPublic(await api('repos/' + repo), repo)
  await git('init', '--template=', '--quiet')
  const base = await fetchBase(git, repo, version, ref)
  await git('checkout', '--no-recurse-submodules', '--detach', base)
  const manifest = join(dir, 'package.json')
  if (!lstatSync(manifest).isFile() || JSON.parse(readFileSync(manifest, 'utf8')).name !== name) {
    throw Error('Upstream package does not match the installed plugin')
  }
  return { base, source: repo }
}

export async function forkSource({ repo, dir, name, version, target, ref }, run = execute) {
  if (!semver.valid(target)) throw Error('Expected a target version')
  dir = resolve(dir)
  const { base } = await publicSource({ repo, dir, name, version, ref }, run)
  const { api, git, fork } = commands(dir, run)
  const user = await account(api)
  const destination = user.login + '/' + repo.split('/')[1]
  let mine = await api('repos/' + destination, true)
  const branch = branchPrefix + target + '-' + randomBytes(8).toString('hex')
  await git('checkout', '--no-recurse-submodules', '-b', branch, base)
  const created = !mine
  if (created) {
    await fork(repo)
    for (let n = 0; n < 6 && !mine; n++) {
      if (n) await wait(n * 500)
      mine = await api('repos/' + destination, true)
    }
  }
  confirmDestination(mine, destination, repo)
  return { owner: user.login, repo: destination, source: repo, branch, base, created }
}

export function validateManifest(before, after, target) {
  const original = JSON.parse(before)
  const candidate = JSON.parse(after)
  for (const section of ['engines', 'peerDependencies']) {
    for (const [key, range] of Object.entries(candidate[section] ?? {})) {
      const allowed = section === 'engines' ? key === 'dsh' : /^@deepseek-ai\/dsh(?:-|$)/.test(key)
      if (!allowed || original[section]?.[key] === range) continue
      if (
        !Object.hasOwn(original[section] ?? {}, key) ||
        typeof range !== 'string' ||
        !range.trim() ||
        semver.validRange(range) === '*' ||
        !semver.satisfies(target, range, { includePrerelease: true })
      )
        throw Error('Invalid DSH compatibility change')
      original[section][key] = range
    }
  }
  if (!isDeepStrictEqual(original, candidate)) throw Error('Unexpected manifest change')
}

async function validateFile(dir, git, base, file, target) {
  if (
    typeof file !== 'string' ||
    !/^(?:package\.json|cordis\.patch\.yml|(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|vue))$/.test(
      file,
    ) ||
    /(?:^|\/)(?:node_modules|secrets?|credentials?|tokens?|passwords?|private[-_]?keys?)(?:[./_-]|$)/i.test(
      file,
    )
  )
    throw Error('Refusing non-source or sensitive file')
  let path = dir
  for (const part of file.split('/')) {
    path = join(path, part)
    if (lstatSync(path).isSymbolicLink()) throw Error('Refusing a linked path')
  }
  const st = lstatSync(path)
  if (
    !st.isFile() ||
    st.size > 512 * 1024 ||
    !/^100(?:644|755) blob /.test(await git('ls-tree', base, '--', file))
  )
    throw Error('Expected an existing tracked source file')
  const text = readFileSync(path, 'utf8')
  if (
    text.includes('\0') ||
    /-----BEGIN [\w ]*PRIVATE KEY|(?:gh[pousr]_|github_pat_|sk-)[a-z\d_-]{15,}|(?:password|secret|token|api[_-]?key)\s*[:=]\s*['"][^\s'"]{6,}|(?:\/Users\/|\/home\/)[\w.-]+\/|https?:\/\/[^/\s]+:[^/\s]+@|\.woa\.com\b/i.test(
      text,
    )
  ) {
    throw Error('Possible private information in candidate source')
  }
  if (file === 'package.json') validateManifest(await git('show', base + ':' + file), text, target)
  return text.trim()
}

export async function publishFix({ dir, fork, files, target }, run = execute) {
  if (
    !validRepo(fork?.repo) ||
    !validRepo(fork.source) ||
    !sha.test(fork.base) ||
    !semver.valid(target) ||
    !fork.branch?.startsWith(branchPrefix + target + '-') ||
    !/^[a-f0-9]{16}$/.test(fork.branch.slice((branchPrefix + target + '-').length)) ||
    !Array.isArray(files) ||
    !files.length ||
    files.length > 40 ||
    new Set(files).size !== files.length
  )
    throw Error('Invalid publication request')
  dir = resolve(dir)
  const { api, git } = commands(dir, run)
  const user = await account(api)
  const { repo, branch, base } = fork
  if (!same(user.login, fork.owner) || !same(repo.split('/')[0], user.login))
    throw Error('Refusing to publish outside your account')
  const path = 'repos/' + repo
  const metadata = await api(path)
  confirmDestination(metadata, repo, fork.source)
  const remoteRef = path + '/git/ref/heads/' + branch
  if (
    metadata.default_branch === branch ||
    (await api(remoteRef, true)) ||
    (await git('branch', '--show-current')) !== branch ||
    (await git('rev-parse', 'HEAD')) !== base
  )
    throw Error('Expected a fresh repair branch at the upstream base')
  const verified = new Map()
  for (const file of files) verified.set(file, await validateFile(dir, git, base, file, target))
  await git(
    '-c',
    'user.name=' + user.login,
    '-c',
    'user.email=' + user.id + '+' + user.login + '@users.noreply.github.com',
    'commit',
    '--only',
    '-m',
    'Adapt plugin to DSH ' + target,
    '--',
    ...files,
  )
  const commit = await git('rev-parse', 'HEAD')
  if (!sha.test(commit) || (await git('rev-parse', 'HEAD^')) !== base) throw Error('Unexpected repair commit')
  const changed = (await git('diff', '--no-renames', '--name-only', '-z', base, commit))
    .split('\0')
    .filter(Boolean)
  if (!changed.length) throw Error('No repair changes')
  for (const file of changed) {
    if (
      !verified.has(file) ||
      (await git('show', commit + ':' + file)) !== verified.get(file) ||
      !/^100(?:644|755) blob /.test(await git('ls-tree', commit, '--', file))
    )
      throw Error('Unverified commit contents')
  }
  await git(
    '-c',
    'credential.helper=!gh auth git-credential',
    'push',
    '--no-follow-tags',
    '--no-recurse-submodules',
    'https://github.com/' + repo + '.git',
    commit + ':refs/heads/' + branch,
  )
  if ((await api(remoteRef)).object?.sha !== commit) throw Error('GitHub did not confirm the repair commit')
  return {
    commit,
    url: 'https://github.com/' + repo + '/commit/' + commit,
    spec: 'github:' + repo + '#' + commit,
  }
}
