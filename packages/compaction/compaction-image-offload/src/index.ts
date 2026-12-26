/**
 * Image offload executor for the compaction seam. When an image-capable route
 * fails a request with `IMAGE_OFFLOAD_REQUIRED`, the plugin records one
 * `image/offload` decision selecting the oldest retained input occurrences
 * and retries through the `agent/request-finish` or `compaction/summary-error` waterfall. Every route
 * sends placeholder text for those occurrences in subsequent requests.
 *
 * A `REQUEST_TOO_LARGE` failure gets the same durable repair: a gateway can cap
 * the encoded body far below the model window, so the token meter may believe a
 * request fits while its image payloads blow the cap. Offloading the oldest half
 * converges in a few rounds and leaves the transcript otherwise intact.
 *
 * @module @deepseek-ai/dsh-compaction-image-offload
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { RequestFinishAction } from '@deepseek-ai/dsh-agent'
import { LlmError, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { IMAGE_OFFLOAD_REQUIRED_CODE, REQUEST_TOO_LARGE_CODE } from '@deepseek-ai/dsh-llm/error'
import { offloadOldestImages } from './image-offload.ts'
import { imageOffloadProjection } from './projection.ts'

export const name = 'compaction-image-offload'
export const inject = ['agents', 'sessions']

/** A body limit supplies no image count. Halving bounds the number of failed attempts. */
function recoverImages(session: Session, nodes: readonly SessionSeq[], failure: LlmFailure): boolean {
  if (failure.code === IMAGE_OFFLOAD_REQUIRED_CODE && failure.offloadImages !== undefined) {
    return offloadOldestImages(session, nodes, failure.offloadImages)
  }
  if (failure.code !== REQUEST_TOO_LARGE_CODE) return false
  return offloadOldestImages(session, nodes, 'half')
}

/**
 * Mount agent and summary recovery listeners without configuration.
 * @param ctx - the plugin context.
 */
export function apply(ctx: Context): void {
  ctx.sessions.registerMessageProjection(imageOffloadProjection)
  ctx.on('agent/request-finish', ({ agent, reason, signal }, next): Promise<RequestFinishAction> => {
    if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
    if (signal.aborted || !recoverImages(agent.session, agent.session.surface.nodes, reason.failure)) return next()
    return Promise.resolve<RequestFinishAction>({ kind: 'retry' })
  })
  ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, error, signal }, next) => {
    if (!(error instanceof LlmError)) return next()
    if (error.code !== IMAGE_OFFLOAD_REQUIRED_CODE && error.code !== REQUEST_TOO_LARGE_CODE) return next()
    signal?.throwIfAborted()
    return recoverImages(session, sourceEventSeqs, error.failure) || next()
  })
}
