/** Source directories are checked through the same filesystem policy used by mutations. */

import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, type TestContext } from 'vitest'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import SandboxPolicy, { setSandboxMode, type Config } from '@deepseek-ai/dsh-sandbox-policy'
import { assertWorkspaceOutsideTemp, outsideTempWorkspaceParent } from '../../../../scripts/snapshot-workspace-parent.ts'
async function fixture(
  { onTestFinished }: TestContext,
  config: (root: string) => Config = root => ({ mode: 'workspace-write', workspaceRoot: join(root, 'primary') }),
) {
  const ctx = new Context()
  // Temp descendants inherit automatic write grants, which would hide a missing source grant or denial.
  const allocated = await mkdtemp(join(outsideTempWorkspaceParent(), 'dsh-policy-sources-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(allocated, { recursive: true, force: true })
  })
  const root = await realpath(allocated)
  assertWorkspaceOutsideTemp(root)
  const primary = join(root, 'primary')
  const secondary = join(root, 'secondary')
  const deployment = join(root, 'deployment')
  const unlisted = join(root, 'unlisted')
  await Promise.all([primary, secondary, deployment, unlisted].map(path => mkdir(path)))
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(SandboxPolicy, config(root))
  await ctx.plugin(SandboxedFileSystem, { cwd: primary })
  const active = await createLiveSession(ctx, { id: brandString<SessionId>('source-owner'), meta: { cwd: primary } })
  const release = ctx.sandboxPolicy.registerWritableRoot(active, secondary)
  return { ctx, primary, secondary, deployment, unlisted, active, release }
}

describe('Workspace source write permissions', () => {
  it('allows a configured sibling and denies unlisted or unowned sources', async (test) => {
    const f = await fixture(test)
    const policy = f.ctx.sandboxPolicy.resolve({ session: f.active })
    expect(policy.workspaceRoot).toBe(f.primary)
    expect(policy.additionalWritableRoots).toEqual([f.secondary])
    const allowed = join(f.secondary, 'allowed.txt')
    await f.ctx.fs.writeText(await f.ctx.fs.resolve(allowed), 'allowed', undefined, undefined, policy)
    expect(await readFile(allowed, 'utf8')).toBe('allowed')
    const denied = join(f.unlisted, 'denied.txt')
    await expect(f.ctx.fs.writeText(await f.ctx.fs.resolve(denied), 'denied', undefined, undefined, policy))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(readFile(denied)).rejects.toMatchObject({ code: 'ENOENT' })
    const unrelated = await createLiveSession(f.ctx, { id: brandString<SessionId>('unowned'), meta: { cwd: f.primary } })
    const unownedPolicy = f.ctx.sandboxPolicy.resolve({ session: unrelated })
    expect(unownedPolicy.additionalWritableRoots).toBeUndefined()
    await expect(f.ctx.fs.writeText(await f.ctx.fs.resolve(allowed), 'denied', undefined, undefined, unownedPolicy))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(await readFile(allowed, 'utf8')).toBe('allowed')
    f.release()
    const withdrawn = f.ctx.sandboxPolicy.resolve({ session: f.active })
    await expect(f.ctx.fs.writeText(await f.ctx.fs.resolve(allowed), 'denied', undefined, undefined, withdrawn))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(await readFile(allowed, 'utf8')).toBe('allowed')
  })

  it('keeps every source nonwritable under read-only and honors the next effective mode', async (test) => {
    const f = await fixture(test, root => ({
      mode: 'read-only', workspaceRoot: join(root, 'primary'), additionalWritableRoots: [join(root, 'deployment')],
    }))
    f.release()
    const readOnly = f.ctx.sandboxPolicy.resolve({ session: f.active })
    expect(readOnly.additionalWritableRoots).toEqual([f.deployment])
    for (const directory of [f.primary, f.secondary, f.deployment]) {
      const path = join(directory, 'readonly.txt')
      await expect(f.ctx.fs.writeText(await f.ctx.fs.resolve(path), 'denied', undefined, undefined, readOnly))
        .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    const revoke = f.ctx.sandboxPolicy.registerWritableRoot(f.active, f.secondary)
    const approved = f.ctx.sandboxPolicy.resolve({ session: f.active, mode: 'workspace-write' })
    expect(approved.additionalWritableRoots).toEqual([f.deployment, f.secondary])
    const allowed = join(f.secondary, 'approved.txt')
    await f.ctx.fs.writeText(await f.ctx.fs.resolve(allowed), 'approved', undefined, undefined, approved)
    expect(await readFile(allowed, 'utf8')).toBe('approved')
    revoke()
    setSandboxMode(f.active, 'read-only')
    expect(f.ctx.sandboxPolicy.resolve({ session: f.active })).toEqual(readOnly)
  })
})
