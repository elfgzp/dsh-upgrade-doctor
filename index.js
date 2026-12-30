import { isAbsolute, dirname, join } from 'node:path'
import semver from 'semver'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { sourcePath } from './candidate.js'
import { inspect as inspectProfile, stateRoot, json, digest } from './doctor.js'

function publicReport({
  current,
  target,
  issues,
  prepared,
  status,
  checked,
  undeclared,
  repairs,
  probeFailed,
}) {
  return {
    current,
    target,
    status,
    ...(probeFailed ? { probeFailed: true } : {}),
    ...(repairs
      ? {
          repairs: repairs.map(({ name, status, sessions, repo, branch, url, failedAt, publication }) => ({
            name,
            status,
            sessions,
            repo,
            branch,
            url,
            failedAt,
            publication,
          })),
        }
      : {}),
    ...(Array.isArray(undeclared) ? { checked, undeclaredCount: undeclared.length } : {}),
    issues: issues.map(({ name, reason, fixable }) => ({ name, reason, fixable })),
    prepared: prepared.map(({ name, from, to }) => ({ name, from, to })),
  }
}

function matchesAcceptedPatch(profileDir, current, item) {
  try {
    if (
      item.status !== 'ready' ||
      item.proof?.runtime !== current ||
      item.proof?.acceptance !== true ||
      !/^repair-[a-zA-Z0-9]+$/.test(item.folder) ||
      !/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/.test(item.name) ||
      !Array.isArray(item.files) ||
      !item.files.length ||
      item.files.length > 12
    )
      return false
    const candidate = join(stateRoot(profileDir, current), item.folder, 'candidate')
    const installed = join(profileDir, 'node_modules', item.name)
    if (!lstatSync(installed).isDirectory() || digest(candidate) !== item.after) return false
    return item.files.every((file) => {
      const actual = sourcePath(installed, file)
      const expected = sourcePath(candidate, file)
      return (
        statSync(actual).size === statSync(expected).size &&
        readFileSync(actual).equals(readFileSync(expected))
      )
    })
  } catch {
    return false
  }
}

// Supply a fixed fact only to the session that produced this tested patch.
// Do not interpolate model output, repository content or user paths into a prompt.
export function repairContext(profileDir, current) {
  const path = join(stateRoot(profileDir, current), 'plan.json')
  let stamp, receipts
  return ({ agent }) => {
    const id = agent?.session?.id
    if (!id) return ''
    try {
      const stat = statSync(path, { throwIfNoEntry: false })
      if (!stat || stat.size > 2 ** 20) return ''
      const version = [stat.ino, stat.mtimeMs, stat.size].join('/')
      if (stamp !== version) {
        const plan = json(path)
        receipts = new Map()
        if (plan.target === current && Array.isArray(plan.repairs)) {
          for (const item of plan.repairs) {
            if (Array.isArray(item?.sessions)) receipts.set(item.sessions.at(-1), item)
          }
        }
        stamp = version
      }
      const item = receipts.get(id)
      if (item && matchesAcceptedPatch(profileDir, current, item)) {
        return '升级助手最新实测记录：此对话的补丁已通过目标版本的行为验收，当前已安装的修复文件与通过测试的补丁逐字节一致。此记录晚于最初的方案，不能证明全部运行场景都已验证。'
      }
    } catch {}
    return ''
  }
}

// Historical sessions remain useful after installation invalidates a pending plan.
// Never present stale candidates or publish state as an active repair.
function repairHistory(profileDir, current) {
  try {
    const plan = json(join(stateRoot(profileDir, current), 'plan.json'))
    if (plan.target !== current || !Array.isArray(plan.repairs)) return []
    return plan.repairs.flatMap((item) => {
      if (typeof item?.name !== 'string' || !Array.isArray(item.sessions)) return []
      const sessions = item.sessions.filter(
        (id) => typeof id === 'string' && /^session-[A-Za-z0-9_-]{1,120}$/.test(id),
      )
      return sessions.length
        ? [
            {
              name: item.name,
              sessions,
              ...(matchesAcceptedPatch(profileDir, current, item) ? { installed: true } : {}),
            },
          ]
        : []
    })
  } catch {
    return []
  }
}

// One queue per host. A second window observing the same release shares the work.
export function createChecker({ profileDir, current, prepare, pending, inspect = inspectProfile }) {
  const complete = new Map()
  const active = new Map()
  let tail = Promise.resolve()
  return async (invocation, target, refresh) => {
    if (invocation?.peer?.principal?.kind !== 'owner' || typeof refresh !== 'boolean') return null
    // Never dispatch the current-version action to the installer or the AI repair queue.
    if (target === 'current' && !refresh) {
      try {
        const { issues, checked, undeclared, exempted } = inspect({ profileDir, current, target: current })
        const history = repairHistory(profileDir, current)
        return {
          ...(history.length ? { history } : {}),
          ...publicReport({
            current,
            target: current,
            issues,
            checked,
            undeclared,
            prepared: [],
            status: issues.length ? 'blocked' : 'clean',
          }),
          exemptedCount: exempted.length,
        }
      } catch {
        return null
      }
    }
    if (target === 'pending' && !refresh && pending) {
      try {
        const plan = pending(profileDir, current)
        return plan ? publicReport(plan) : null
      } catch {
        return null
      }
    }
    if (
      typeof target !== 'string' ||
      target.length > 100 ||
      semver.valid(target) !== target ||
      !semver.gt(target, current)
    )
      return null
    if (active.has(target)) return active.get(target)
    if (!refresh && complete.has(target)) return complete.get(target)
    if (active.size >= 4) return null
    if (refresh) complete.delete(target)
    const task = tail
      .then(async () => {
        const report = publicReport(await prepare({ profileDir, current, target }))
        if (complete.size >= 16) complete.delete(complete.keys().next().value)
        complete.set(target, report)
        return report
      })
      .catch(() => null)
      .finally(() => {
        active.delete(target)
      })
    active.set(target, task)
    tail = task
    return task
  }
}

export const inject = ['profileContext']

// Load the optional host services only when the plugin is mounted in DSH.
export async function apply(ctx) {
  const profileDir = ctx.profileContext?.dir
  if (!profileDir || !isAbsolute(profileDir)) return
  try {
    const [{ TypertRemoteService, Remote }, { getDshRuntimeVersion }, { prepare, pending }] =
      await Promise.all([
        import('@deepseek-ai/dsh-typert-protocol'),
        import('@deepseek-ai/dsh-app-boot'),
        import('./doctor.js'),
      ])
    const current = getDshRuntimeVersion()
    if (!semver.valid(current) || typeof prepare !== 'function') throw new Error()
    const { prepareUpgrade } = await import('./repair.js')
    const { supportLegacyWorkspaces } = await import('./session.js')
    supportLegacyWorkspaces(ctx, dirname(stateRoot(profileDir, '0.0.0')))
    ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.context({
        name: 'upgrade-doctor-receipt',
        order: 100,
        interpolate: false,
        text: repairContext(profileDir, current),
      })
    })
    const runtime =
      process.platform === 'darwin'
        ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
        : process.argv[1]?.endsWith('/@deepseek-ai/dsh/lib/bin.js') && isAbsolute(process.argv[1])
          ? process.argv[1]
          : 'dsh'
    const run = createChecker({
      profileDir,
      current,
      prepare: (opts) => prepareUpgrade({ ...opts, runtime }),
      pending,
    })
    class UpgradeDoctor extends TypertRemoteService {
      constructor(scope) {
        super(scope, 'upgradeDoctor')
      }
      async check(target, refresh) {
        return run(this.ctx.invocation, target, refresh)
      }
    }
    // Apply Typert's public method decorator without requiring a TS build.
    Remote(UpgradeDoctor.prototype.check, {
      kind: 'method',
      name: 'check',
      private: false,
      static: false,
      addInitializer(init) {
        init.call(Object.create(UpgradeDoctor.prototype))
      },
    })
    ctx.effect(() => ctx.plugin(UpgradeDoctor), 'upgrade-doctor: host service')
  } catch {
    ctx.logger?.warn?.('Upgrade Doctor 的宿主接口暂不可用，可运行独立命令检查。')
  }
}
