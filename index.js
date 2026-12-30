import { isAbsolute, dirname } from 'node:path'
import semver from 'semver'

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

// One queue per host. A second window observing the same release shares the work.
export function createChecker({ profileDir, current, prepare, pending }) {
  const complete = new Map()
  const active = new Map()
  let tail = Promise.resolve()
  return async (invocation, target, refresh) => {
    if (invocation?.peer?.principal?.kind !== 'owner' || typeof refresh !== 'boolean') return null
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

// Keep optional Desktop services out of CLI-only usage and non-Desktop profiles.
export async function apply(ctx) {
  const profileDir = ctx.profileContext?.dir
  if (!profileDir || !isAbsolute(profileDir)) return
  try {
    const [{ TypertRemoteService, Remote }, { getDshRuntimeVersion }, { prepare, pending, stateRoot }] =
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
    const runtime =
      process.platform === 'darwin'
        ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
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
