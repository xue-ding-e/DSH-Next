import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader, type SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { onTestFinished } from 'vitest'

/**
 * Reconstruct a real Agent Inbox through the public factory without a persistence writer.
 * @param id - Session to publish.
 * @param seed - stored events to replay.
 * @param childOf - parent for a child Agent.
 * @returns the context-owned production Agent and its reconstructed Session.
 */
export async function recallAgent(id: SessionId, seed?: readonly SessionEvent[], childOf?: SessionId) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  const meta = childOf === undefined ? {} : { origin: 'subagent' as const, parentSession: childOf }
  const header = buildSessionHeader(id, meta)
  const data = await ctx.sessionData.create(header, seed === undefined ? {} : { seed })
  const { agent } = await ctx.agents.createFromData(data)
  // Structural Inbox commands do not wake the model driver.
  return { ctx, agent, session: agent.session, inbox: agent.inbox }
}
