/** Electron request lifecycle for a single-installer transfer, including redirects and body reads. */
import type { EventEmitter } from 'node:events'
import type { IncomingHttpHeaders, OutgoingHttpHeaders, RequestOptions } from 'node:http'
import type { Readable } from 'node:stream'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** HTTP metadata on the readable returned by Electron net.request. */
export interface InstallerResponse extends Readable {
  readonly statusCode?: number | undefined
  readonly headers: IncomingHttpHeaders
}

/** Operations the transport uses on an Electron ClientRequest. */
export interface InstallerRequest extends Pick<EventEmitter, 'on' | 'once'> {
  abort(): void
  end(): void
}

/** Opens a GET without automatically following redirects. */
export type InstallerRequestFactory = (
  options: RequestOptions,
  receive: (response: InstallerResponse) => void,
) => InstallerRequest

interface RequestContext<T> {
  readonly create: InstallerRequestFactory
  readonly headers: OutgoingHttpHeaders | null | undefined
  readonly offset: number
  readonly idleTimeoutMs: number
  readonly maxRedirects: number
  readonly signal: AbortSignal
  readonly consume: (response: InstallerResponse, signal: AbortSignal, onBytes: () => void) => Promise<T>
}

/**
 * Consume an installer response on the updater's Electron session.
 * @param url - Installer URL from the selected feed.
 * @param context - Request, cancellation, and response body ownership for this transfer.
 * @returns The consumer's result after closing any unread response.
 */
export async function requestInstaller<T>(url: URL, context: RequestContext<T>): Promise<T> {
  let current = url
  let sourceHeaders = context.headers
  for (let redirects = 0; ; redirects++) {
    const result = await requestOnce(current, installerHeaders(sourceHeaders, context.offset), context)
    if (result.kind === 'response') return result.value
    if (redirects >= context.maxRedirects) {
      throw new HarnessError('Desktop installer redirected too many times', 'UPDATE_INSTALLER_REDIRECT')
    }
    const next = redirectTarget(result.location, current)
    // A feed can supply credential headers with arbitrary names. Only transport headers cross origins.
    if (next.origin !== current.origin) sourceHeaders = undefined
    current = next
  }
}

function installerHeaders(source: OutgoingHttpHeaders | null | undefined, offset: number): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(source ?? {})) {
    const lower = name.toLowerCase()
    if (lower !== 'accept-encoding' && lower !== 'range' && lower !== 'if-range' && lower !== 'cache-control') {
      headers[name] = value
    }
  }
  if (!Object.keys(headers).some(name => name.toLowerCase() === 'user-agent')) {
    headers['User-Agent'] = 'electron-builder'
  }
  headers['Cache-Control'] = 'no-cache'
  headers['Accept-Encoding'] = 'identity'
  if (offset > 0) headers.Range = `bytes=${offset}-`
  return headers
}

function redirectTarget(location: string, current: URL): URL {
  const next = URL.parse(location, current)
  if (next === null || (next.protocol !== 'http:' && next.protocol !== 'https:') || next.username || next.password) {
    throw new HarnessError('Desktop installer returned an invalid redirect', 'UPDATE_INSTALLER_REDIRECT')
  }
  return next
}

type HeadersResult = { kind: 'response'; response: InstallerResponse } | { kind: 'redirect'; location: string }
type RequestResult<T> = { kind: 'response'; value: T } | { kind: 'redirect'; location: string }

async function requestOnce<T>(
  url: URL,
  headers: OutgoingHttpHeaders,
  context: RequestContext<T>,
): Promise<RequestResult<T>> {
  context.signal.throwIfAborted()
  const body = new AbortController()
  const reply = Promise.withResolvers<HeadersResult>()
  let response: InstallerResponse | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const state: { phase: 'active' | 'redirecting' | 'closed' } = { phase: 'active' }
  const stopTimer = (): void => { clearTimeout(timer) }
  const fail = (error: Error): void => {
    if (state.phase !== 'active' || body.signal.aborted) return
    stopTimer()
    body.abort(error)
    reply.reject(error)
  }
  const interrupted = (cause?: Error): void => {
    if (response?.readableEnded) return
    fail(new HarnessError('Desktop installer connection was interrupted', 'UPDATE_INSTALLER_CONNECTION', { cause }))
  }
  const refresh = (): void => {
    stopTimer()
    if (body.signal.aborted || response?.readableEnded) return
    timer = setTimeout(() => {
      fail(new HarnessError('Desktop update connection timed out', 'ETIMEDOUT'))
    }, context.idleTimeoutMs)
  }
  const cancelled = (): void => {
    const reason: unknown = context.signal.reason
    fail(reason instanceof Error ? reason : new HarnessError('Desktop installer download cancelled', 'UPDATE_INSTALLER_CANCELLED', { cause: reason }))
  }

  let request: InstallerRequest
  const redirect = (location: string): void => {
    if (state.phase !== 'active' || body.signal.aborted) return
    state.phase = 'redirecting'
    stopTimer()
    reply.resolve({ kind: 'redirect', location })
    request.abort()
  }
  try {
    request = context.create({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      headers,
    }, (incoming) => {
      incoming.on('error', interrupted)
      if (state.phase !== 'active') {
        incoming.destroy()
        return
      }
      response = incoming
      incoming.once('aborted', interrupted)
      incoming.once('end', stopTimer)
      const location = incoming.headers.location
      if (incoming.statusCode !== undefined && incoming.statusCode >= 300 && incoming.statusCode < 400
        && typeof location === 'string') {
        redirect(location)
      } else {
        refresh()
        reply.resolve({ kind: 'response', response: incoming })
      }
    })
  } catch (error) {
    throw new HarnessError('Could not start the desktop installer request', 'UPDATE_INSTALLER_CONNECTION', { cause: error })
  }
  request.on('error', interrupted)
  request.once('aborted', interrupted)
  request.once('redirect', (_status: number, _method: string, location: string) => {
    redirect(location)
  })
  context.signal.addEventListener('abort', cancelled, { once: true })

  try {
    refresh()
    try {
      request.end()
    } catch (error) {
      fail(new HarnessError('Could not send the desktop installer request', 'UPDATE_INSTALLER_CONNECTION', { cause: error }))
    }
    const result = await reply.promise
    body.signal.throwIfAborted()
    context.signal.throwIfAborted()
    if (result.kind === 'redirect') return result
    const value = await context.consume(result.response, body.signal, refresh)
    body.signal.throwIfAborted()
    return { kind: 'response', value }
  } catch (error) {
    body.signal.throwIfAborted()
    throw error
  } finally {
    const abortRequest = state.phase === 'active' && !response?.readableEnded
    state.phase = 'closed'
    stopTimer()
    context.signal.removeEventListener('abort', cancelled)
    if (abortRequest) request.abort()
    if (response !== undefined && !response.readableEnded) response.destroy()
  }
}
