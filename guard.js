// Mounted only in the short-lived headless process. A deny reason is final in DSH.
export const inject = ['tools']

export function apply(ctx) {
  const marker = process.env.DSH_DOCTOR_GUARD
  if (!marker) throw Error('Missing proposal guard handshake')
  ctx.tools.guard(() => 'Tools disabled for this repair proposal')
  process.stderr.write(marker + '\n')
}
