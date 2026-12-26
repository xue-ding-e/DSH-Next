/** Environment grants belong to a live Session and expire with their registrations. */

import { brandString } from '@deepseek-ai/dsh-brand'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session } from '@deepseek-ai/dsh-session-store'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, type TestContext } from 'vitest'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

async function sessionAt(ctx: Context, id: string, cwd?: string): Promise<Session> {
  const sessionId = brandString<SessionId>(id)
  return createUnpublishedSession(ctx, {
    id: sessionId,
    header: {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: 0,
      isSeeded: false,
      ...cwd === undefined ? {} : { cwd },
    },
  })
}

async function mounted(
  { onTestFinished }: TestContext,
  additionalWritableRoots?: string[],
) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, {
    mode: 'workspace-write', workspaceRoot: '/fallback',
    ...additionalWritableRoots === undefined ? {} : { additionalWritableRoots },
  })
  return ctx
}

describe('Session directory registrations', () => {
  it('deduplicates explicit roots and releases only the grants of their owning Session', async (test) => {
    const ctx = await mounted(test, ['/deployment', '/deployment'])
    const active = await sessionAt(ctx, 'source-owner', '/work/primary')
    const other = await sessionAt(ctx, 'other-owner', '/work/other')
    let sources = ['/work/primary', '/work/secondary']
    ctx.provide('workspaceRegistry', {
      list: () => [{ sessionIds: [active.id], sourcePaths: sources }],
    } as never)
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toEqual(['/deployment', '/work/secondary'])
    expect(ctx.sandboxPolicy.resolve({ session: active, mode: 'read-only' }).additionalWritableRoots).toEqual(['/deployment'])
    expect(ctx.sandboxPolicy.resolve({ session: other }).additionalWritableRoots).toEqual(['/deployment'])
    const release = ctx.sandboxPolicy.registerWritableRoot(active, '/work/secondary')
    sources = ['/work/primary']
    ctx.sandboxPolicy.registerWritableRoot(other, '/work/other-source')
    const original = ctx.sandboxPolicy.resolve({ session: active })
    expect(original.additionalWritableRoots).toEqual(['/deployment', '/work/secondary'])
    expect(Object.isFrozen(original.additionalWritableRoots)).toBe(true)
    release()
    expect(ctx.sandboxPolicy.resolve({ session: active }).additionalWritableRoots).toEqual(['/deployment'])
    expect(ctx.sandboxPolicy.resolve({ session: other }).additionalWritableRoots).toEqual(['/deployment', '/work/other-source'])
    expect(original.additionalWritableRoots).toEqual(['/deployment', '/work/secondary'])
  })
})
