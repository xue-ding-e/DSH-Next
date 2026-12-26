import { checkpointRowsOf, createLiveSession, createUnpublishedSession, MemorySessionDataService, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, type SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session as SessionInterface } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SurfaceIntent, UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { inboxProjectionDefinition, ReactLoopInbox } from '../src/inbox.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

function unsupportedInbox(): Agent['inbox'] {
  const rejectMutation = (): never => {
    throw new Error('this test Agent does not support Inbox mutations')
  }
  return {
    nextTurn: [], nextStep: [], clear: rejectMutation, append: rejectMutation,
    prepend: rejectMutation, replace: rejectMutation, remove: rejectMutation, recall: rejectMutation, splice: rejectMutation,
  }
}

async function stubAgent(ctx: Context, rawId: string, overrides: Partial<Agent> = {}): Promise<Agent> {
  const id = brandString<SessionId>(rawId)
  const session = overrides.session ?? await createUnpublishedSession(ctx, { id })
  const agentCtx = overrides.ctx ?? new Context()
  return {
    id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx: agentCtx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    wake: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
    ...overrides,
  }
}

async function inboxAgent(rawId: string): Promise<{
  ctx: Context
  session: SessionInterface
  agent: Agent
  inbox: ReactLoopInbox
  stateOf: (session: SessionInterface) => import('../src/inbox.ts').InboxProjectionState
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
  const session = await createLiveSession(ctx, { id: brandString<SessionId>(rawId) })
  const agent = await stubAgent(ctx, rawId, { ctx, session })
  const inbox = new ReactLoopInbox(() => projection.stateOf(session), session, agentEvents(ctx, agent))
  Object.assign(agent, { inbox })
  return { ctx, session, agent, inbox, stateOf: subject => projection.stateOf(subject) }
}

async function reconstructPersistedInbox(
  rawId: string,
  populate: (session: SessionInterface) => void,
): Promise<Error> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  // The data service is mounted before creation: createLiveSession reuses it, and a second
  // sessionData provider cannot register on the same Context.
  await ctx.plugin(MemorySessionDataService)
  const session = await createLiveSession(ctx, { id: brandString<SessionId>(rawId) })
  populate(session)
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
  const agent = await stubAgent(ctx, rawId, { ctx, session })
  const inbox = new ReactLoopInbox(() => projection.stateOf(session), session, agentEvents(ctx, agent))
  try {
    void inbox.nextTurn
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('persisted inbox reconstruction unexpectedly succeeded')
}

describe('ReactLoopInbox', () => {
  it('retains inbox reads after the shared registration is released', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('inbox-projection') })
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }],
      source: { kind: 'user' },
    })
    session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [pending],
    })
    const agent = await stubAgent(ctx, 'inbox-projection', { ctx, session })
    const dispatch = agentEvents(ctx, agent)
    const first = new ReactLoopInbox(() => projection.stateOf(session), session, dispatch)
    const second = new ReactLoopInbox(() => projection.stateOf(session), session, dispatch)

    expect(first.nextTurn).toEqual([pending])
    expect(second.nextTurn).toEqual([pending])
    expect(ctx.sessionProjections.getProjections(session).values.inbox).toEqual({
      'next-turn': [pending],
      'next-step': [],
    })
    const row = checkpointRowsOf(ctx, session).inbox

    await projection.dispose()
    expect(checkpointRowsOf(ctx, session)).toHaveProperty('inbox', row)
    expect(checkpointRowsOf(ctx, await createLiveSession(ctx, { id: brandString<SessionId>('inbox-after-registration-release') }))).not.toHaveProperty('inbox')
    expect(first.nextTurn).toEqual([pending])
    first.clear()
    expect(second.nextTurn).toEqual([])
    expect(ctx.sessionProjections.getProjections(session).values.inbox).toBeUndefined()
  })

  it('rejects invalid durable coordinates and duplicate identities during reconstruction', async () => {
    const outOfRange = await reconstructPersistedInbox('invalid-inbox-range', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      })
    })
    expect(outOfRange.message).toBe('invalid persisted inbox splice at session seq 0')
    expect((outOfRange.cause as Error).message).toBe('invalid inbox splice')

    const pending = createUserMessage({
      content: [{ type: 'text', text: 'duplicate' }],
      source: { kind: 'user' },
    })
    const duplicate = await reconstructPersistedInbox('invalid-inbox-duplicate', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, inserted: [pending],
      })
      session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, inserted: [pending],
      })
    })
    expect(duplicate.message).toBe('invalid persisted inbox splice at session seq 1')
    expect((duplicate.cause as Error).message).toBe(`message "${pending.id}" is already pending`)
  })

  it('projects inherited inbox events in a forked session', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
    const parent = await createLiveSession(ctx, { id: brandString<SessionId>('inbox-fork-parent') })
    const parentAgent = await stubAgent(ctx, 'inbox-fork-parent', { ctx, session: parent })
    const parentInbox = new ReactLoopInbox(() => projection.stateOf(parent), parent, agentEvents(ctx, parentAgent))
    const inherited = createUserMessage({
      content: [{ type: 'text', text: 'parent pending' }],
      source: { kind: 'user' },
    })
    parentInbox.append('next-turn', inherited)
    const events = parent.snapshotEvents()
    const cut = events.at(-1)!.seq
    const child = await createLiveSession(ctx, {
      id: brandString<SessionId>('inbox-fork-child'),
      seed: buildForkSeed(events, cut),
      inheritedEventCount: SessionLogOffset(cut + 1),
      meta: { isSeeded: true },
    })
    const childAgent = await stubAgent(ctx, 'inbox-fork-child', { ctx, session: child })
    const childInbox = new ReactLoopInbox(() => projection.stateOf(child), child, agentEvents(ctx, childAgent))

    expect(child.inheritedEventCount).toBe(parent.snapshotEvents().length)
    expect(childInbox.nextTurn).toEqual([inherited])

    const own = createUserMessage({
      content: [{ type: 'text', text: 'child pending' }],
      source: { kind: 'user' },
    })
    childInbox.append('next-turn', own)
    expect(childInbox.nextTurn).toEqual([inherited, own])

  })

  it('updates the projection cell before session observers run', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-live-projection')
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'direct' }],
      source: { kind: 'user' },
    })
    let observed: readonly UserMessage[] | undefined
    ctx.on('session/event', (subject, event) => {
      if (subject === session && event.type === 'agent/inbox/spliced') {
        observed = inbox.nextTurn
      }
    })

    inbox.append('next-turn', pending)

    expect(observed).toEqual([pending])
    expect(ctx.sessionProjections.getProjections(session).values.inbox).toEqual({
      'next-turn': [pending], 'next-step': [],
    })
  })

  it('replaces a pending message by identity across both lists', async () => {
    const { ctx, agent } = await inboxAgent('replace-inbox')
    const inserted: UserMessage[] = []
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => void inserted.push(message))
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const original = createUserMessage({
      content: [{ type: 'text', text: 'original' }],
      source: { kind: 'user' },
    })
    const nextStep = createUserMessage({
      content: [{ type: 'text', text: 'step' }],
      source: { kind: 'user' },
    })
    const replacement = createUserMessage({
      content: [{ type: 'text', text: 'replacement' }],
      source: { kind: 'user' },
    })
    const editedStep = freezeMessage({
      ...nextStep,
      content: [{ type: 'text', text: 'edited step' }],
    })
    agent.inbox.append('next-turn', original)
    agent.inbox.append('next-step', nextStep)

    expect(agent.inbox.replace(createUserMessage({
      content: [{ type: 'text', text: 'missing' }],
      source: { kind: 'user' },
    }).id, replacement)).toBe(false)
    expect(agent.inbox.replace(original.id, replacement)).toBe(true)
    expect(agent.inbox.replace(nextStep.id, editedStep)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([replacement])
    expect(agent.inbox.nextStep).toEqual([editedStep])
    expect(discarded).toEqual([original, nextStep])
    expect(inserted).toEqual([original, nextStep, replacement, editedStep])
    expect(() => { agent.inbox.replace(editedStep.id, replacement) })
      .toThrow(`message "${replacement.id}" is already pending`)
  })

  it('normalizes splice coordinates, rejects duplicate identities, and reports missing removals', async () => {
    const { agent } = await inboxAgent('splice-inbox')
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    })
    const prefixed = createUserMessage({
      content: [{ type: 'text', text: 'prefixed' }],
      source: { kind: 'user' },
    })

    agent.inbox.splice('next-turn', Number.NaN, Number.NaN, [first, second])
    expect(agent.inbox.nextTurn).toEqual([first, second])
    expect(agent.inbox.splice('next-turn', -1, 1, [])).toEqual([second])
    agent.inbox.prepend('next-turn', prefixed)
    expect(agent.inbox.nextTurn).toEqual([prefixed, first])
    expect(agent.inbox.remove(second.id)).toBe(false)
    expect(() => { agent.inbox.append('next-step', first) }).toThrow(`message "${first.id}" is already pending`)
  })

  it('clears both pending lists as durable cancellations', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-inbox')
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
    expect(discarded).toEqual([nextStep, nextTurn])
    expect(session.snapshotEvents().slice(beforeClear).map(event => event.type === 'agent/inbox/spliced'
      ? event.data
      : event.type)).toEqual([
      { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    ])

    agent.inbox.clear()
    expect(session.snapshotEvents()).toHaveLength(beforeClear + 2)
  })

  it.each([false, true])('requeues unopened input with its placement and companion messages (replayed = %s)', async (replayed) => {
    const { ctx, session, inbox, stateOf } = await inboxAgent('return-inbox-admission')
    const original = createUserMessage({ content: [{ type: 'text', text: 'original' }], source: { kind: 'user' } })
    const replacement = createUserMessage({ content: [{ type: 'text', text: 'replacement' }], source: { kind: 'user' } })
    const companion = createUserMessage({ content: [{ type: 'text', text: 'companion' }], source: { kind: 'user' } })
    const prior = session.append('user/message', original, { surfaceOp: 'append' }).seq
    const surfaceIntent: SurfaceIntent<'user/message'> = {
      surfaceOp: { op: 'replace', startSeq: prior, endSeq: prior },
      sourceEventSeqs: [prior],
      conversationOp: { op: 'replace', start: prior, end: prior },
    }
    const admission = { messageId: replacement.id, surfaceIntent, followingMessages: [companion] }
    const expected = [{ message: replacement, surfaceIntent }, { message: companion }]
    inbox.splice('next-turn', 0, 0, [replacement], [admission])
    session.append('turn/start', { turn: 1 })
    expect(inbox.claimWithIntents('next-turn', 1)).toEqual(expected)

    let resumed = inbox
    if (replayed) {
      session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
      const restored = await createLiveSession(ctx, { id: brandString<SessionId>('restored-admission'), seed: session.snapshotEvents() })
      const resumedAgent = await stubAgent(ctx, restored.id, { ctx, session: restored })
      resumed = new ReactLoopInbox(() => stateOf(restored), restored, agentEvents(ctx, resumedAgent))
      resumed.restoreInterrupted()
    } else {
      inbox.returnClaims()
      expect(session.snapshotEvents().at(-1)).toMatchObject({ type: 'agent/inbox/spliced', data: { admissions: [admission] } })
      session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    }
    expect(resumed.nextTurn).toEqual([replacement])
    expect(resumed.claimWithIntents('next-turn', 2)).toEqual(expected)
  })
})

it('commits recall content and removal in one splice before publishing discard notifications', async () => {
  const { ctx, session, agent, inbox } = await inboxAgent('durable-recall')
  const before = createUserMessage({ content: [{ type: 'text', text: 'before' }], source: { kind: 'user' } })
  const pending = createUserMessage({ content: [{ type: 'text', text: 'recover me' }], source: { kind: 'user' } })
  inbox.append('next-turn', before)
  inbox.append('next-turn', pending)
  const priorLength = session.snapshotEvents().length
  const recallId = 'recall-atomic' as import('@deepseek-ai/dsh-brand').Branded<'session-request-id'>
  ctx.on('agent/inbox/discarded', ({ agent: observed }) => {
    if (observed !== agent) return
    expect(session.snapshotEvents().at(-1)).toMatchObject({ type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 1, removedCount: 1, inserted: [], outcome: 'canceled',
      recall: { requestId: recallId, message: pending },
    } })
  })
  expect(inbox.recall(pending.id, recallId)).toBe(true)
  expect(session.snapshotEvents()).toHaveLength(priorLength + 1)
  expect(inbox.nextTurn).toEqual([before])
  // The unchanged Session reader must accept optional recall metadata on the
  // existing event; the ordinary Inbox fold still sees only a cancellation.
  const seed = JSON.parse(JSON.stringify(session.snapshotEvents())) as SessionEvent[]
  const restored = await createUnpublishedSession(ctx, { id: session.id, seed, header: session.header })
  expect(restored.snapshotEvents().findLast(event => event.type === 'agent/inbox/spliced')).toMatchObject({ data: { recall: { message: pending } } })
})

it('does not recall next-step or plugin input and does not append a second removal', async () => {
  const { session, inbox } = await inboxAgent('recall-reject')
  const pending = createUserMessage({ content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' } })
  inbox.append('next-step', pending)
  const recallId = 'recall-reject' as import('@deepseek-ai/dsh-brand').Branded<'session-request-id'>
  const count = session.snapshotEvents().length
  expect(inbox.recall(pending.id, recallId)).toBe(false)
  expect(session.snapshotEvents()).toHaveLength(count)
  expect(inbox.nextStep).toEqual([pending])
})
