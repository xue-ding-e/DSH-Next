/** User-facing conversation generations over the append-only Session log. */

import { isReplacementSurfaceEvent } from './surface.ts'
import type { ConversationOp, SessionEvent, SessionSeq, SurfaceEvent } from './types.ts'

/** One committed user-facing replacement and the event that committed it. */
export interface ConversationReplacement extends ConversationOp {
  readonly seq: SessionSeq
}

/** One merged inclusive interval hidden from the current conversation. */
export interface ConversationHiddenRange {
  readonly start: SessionSeq
  readonly end: SessionSeq
}

/**
 * Test whether an event commits a user-facing conversation replacement.
 * @param event - Session event to inspect.
 * @returns whether the event carries a conversation replacement operation.
 */
export function isConversationReplacementEvent(
  event: SessionEvent,
): event is SurfaceEvent & { conversationOp: ConversationOp } {
  return event.type === 'user/message' && isReplacementSurfaceEvent(event) && event.conversationOp?.op === 'replace'
}

/** Replay and append callers report a malformed event through their own typed failures. */
function invalidConversation(message: string): Error {
  return /* plain-error: The enclosing log reader classifies malformed event metadata as storage corruption. */ new Error(message)
}

/**
 * Validate one candidate's conversation metadata against the preceding log.
 * @param log - events already committed before the candidate event.
 * @param event - candidate event to validate.
 * @throws when a replacement has invalid metadata or cites events outside the preceding log.
 */
export function validateConversationEvent(log: readonly SessionEvent[], event: SessionEvent): void {
  const op: unknown = event.conversationOp
  if (op === undefined) return
  if (event.type !== 'user/message') throw invalidConversation(`session event "${event.type}" cannot carry conversationOp`)
  if (!isReplacementSurfaceEvent(event)) {
    throw invalidConversation('conversation replacement requires a replacement surfaceOp')
  }
  if (op === null || typeof op !== 'object' || Array.isArray(op)
    || Object.keys(op).length !== 3 || !('op' in op) || op.op !== 'replace' || !('start' in op) || !('end' in op)) {
    throw invalidConversation('conversationOp must be an exact replace operation')
  }
  const { start, end } = op
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0
    || typeof end !== 'number' || !Number.isSafeInteger(end) || end < start) {
    throw invalidConversation('conversation replacement requires non-negative safe start <= end')
  }
  if (end >= event.seq || log[start]?.seq !== start || log[end]?.seq !== end) {
    throw invalidConversation('conversation replacement must reference an existing earlier event range')
  }
}

/**
 * Test whether one raw event sequence belongs to the current conversation generation.
 * @param seq - raw event sequence to test.
 * @param hiddenRanges - sorted inclusive ranges hidden by replacements.
 * @returns whether the sequence is visible.
 */
export function isConversationSeqVisible(seq: number, hiddenRanges: readonly ConversationHiddenRange[]): boolean {
  let low = 0
  let high = hiddenRanges.length - 1
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2)
    const range = hiddenRanges[middle] as ConversationHiddenRange
    if (seq < range.start) high = middle - 1
    else if (seq > range.end) low = middle + 1
    else return false
  }
  return true
}
