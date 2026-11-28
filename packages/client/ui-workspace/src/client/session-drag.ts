/** Session and composer reference payloads shared by sidebar drag sources. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference/uri'
import type { SessionDragType } from './contract/slots.ts'

/** Native drag format accepted by the conversation composer. */
export const SESSION_REFERENCE_DRAG_TYPE = 'application/x-dsh-session-reference'

/** Native drag format accepted by the right Sidebar. */
const SESSION_DRAG_TYPE: SessionDragType = 'application/x-dsh-session'

/**
 * Write the Session id for the right Sidebar and the structured reference for the composer.
 * @param transfer - current native drag data.
 * @param sessionId - conversation to reference.
 * @param label - title displayed by the composer chip.
 */
export function writeSessionDragData(transfer: DataTransfer, sessionId: SessionId, label: string): void {
  const mention = formatSessionReferenceMention({ sessionId, label })
  transfer.setData(SESSION_DRAG_TYPE, sessionId)
  transfer.setData(SESSION_REFERENCE_DRAG_TYPE, JSON.stringify({ sessionId, label, mention }))
}
