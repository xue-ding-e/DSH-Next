import type { SessionPendingInteraction, SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * The browser selects status from the common fields of any Composer plugin's pending interaction.
 * @param sessionId - Session reporting the status.
 * @param kind - interaction discriminator.
 * @returns a status fixture with no live Composer actions.
 */
export function pending(sessionId: SessionId, kind: SessionPendingInteractionBase['kind']): SessionPendingInteraction {
  const status: Partial<SessionPendingInteractionBase> = { key: `${kind}:1`, kind, sessionId }
  return status as SessionPendingInteraction
}
