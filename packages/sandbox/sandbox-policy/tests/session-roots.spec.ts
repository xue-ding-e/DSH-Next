import type { Session } from '@deepseek-ai/dsh-session-store'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it } from 'vitest'
import SandboxPolicyService from '../src/index.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })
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

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: '/fallback' })
  const session = await sessionAt(ctx, 'roots-owner', '/primary')
  return { ctx, session }
}

describe('unapproved Session root requests', () => {
  it('captures a detached snapshot without changing effective write policy', async () => {
    const { ctx, session } = await fixture()
    const roots = [{ path: '/source', access: 'write' as const }]
    const before = ctx.sandboxPolicy.resolve({ session })
    ctx.sandboxPolicy.initializeRequestedRoots(session, roots)
    roots[0]!.path = '/later-workspace-default'
    expect(ctx.sandboxPolicy.requestedRootsOf(session)).toEqual([{ path: '/source', access: 'write' }])
    expect(ctx.sandboxPolicy.resolve({ session })).toEqual(before)
    expect(session.header.cwd).toBe('/primary')
    expect(session.snapshotEvents()).toContainEqual(expect.objectContaining({ type: 'sandbox/roots-requested', data: { roots: [{ path: '/source', access: 'write' }] } }))
    expect(session.snapshotEvents().some(event => event.ignorable === true)).toBe(false)
  })
  it('keeps old Sessions empty and rejects recapture or capture after a turn starts', async () => {
    const { ctx, session } = await fixture()
    expect(ctx.sandboxPolicy.requestedRootsOf(session)).toBeNull()
    ctx.sandboxPolicy.initializeRequestedRoots(session, [])
    expect(() => { ctx.sandboxPolicy.initializeRequestedRoots(session, [{ path: '/later', access: 'reference' }]) }).toThrow(/already/)
    const started = await sessionAt(ctx, 'started', '/primary')
    started.append('turn/start', { turn: 1 })
    expect(() => { ctx.sandboxPolicy.initializeRequestedRoots(started, []) }).toThrow(/started/)
  })
  it('restores imported and fork-prefix requests only as unapproved metadata', async () => {
    const { ctx, session } = await fixture()
    const before = session.snapshotEvents()
    ctx.sandboxPolicy.initializeRequestedRoots(session, [{ path: '/external', access: 'write' }])
    const imported = await createUnpublishedSession(ctx, { id: brandString<SessionId>('imported'), header: { ...session.header, id: brandString<SessionId>('imported') }, seed: session.snapshotEvents() })
    const earlier = await createUnpublishedSession(ctx, { id: brandString<SessionId>('earlier-cut'), header: { ...session.header, id: brandString<SessionId>('earlier-cut') }, seed: before })
    expect(ctx.sandboxPolicy.requestedRootsOf(imported)).toEqual([{ path: '/external', access: 'write' }])
    expect(ctx.sandboxPolicy.requestedRootsOf(earlier)).toBeNull()
    expect(ctx.sandboxPolicy.resolve({ session: imported })).not.toHaveProperty('additionalWritableRoots')
    expect(ctx.sandboxPolicy.resolve({ session: earlier })).not.toHaveProperty('additionalWritableRoots')
  })
})
