/** Bounded Host-owned route grants. Wire fields never manufacture browser authority. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionAuthentication } from '@deepseek-ai/dsh-client-connection'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MailboxError, type MailboxId } from '@deepseek-ai/dsh-session-mailbox'
import { MailboxOutcomeUnavailableError, type HostMailboxAdapter } from '@deepseek-ai/dsh-session-mailbox/host'
import type { MailboxOperation, MailboxRoute } from './types.ts'

interface Grant {
  readonly peer: PeerScope
  readonly route: MailboxRoute
  readonly cancel: AbortController
  readonly expires: number
  readonly timer: ReturnType<typeof setTimeout>
}
interface Selection { readonly grant: Grant; readonly token: object }

/**
 * Short-lived grants for the Host's authenticated owner browsers. Each grant belongs to the exact Peer that issued it.
 */
export class MailboxSelectionRegistry {
  private readonly grants = new Map<string, Grant>()
  private readonly selections = new Map<string, Selection>()
  private closed = false

  /**
   * @param authentication - Host verifier registry that owns authenticated browser Peers.
   * @param adapter - privately owned queue-only adapter.
   */
  constructor(
    private readonly authentication: Pick<ConnectionAuthentication, 'isAuthenticatedBrowserPeer'>,
    private readonly adapter: HostMailboxAdapter,
  ) {}

  /**
   * Admit a live invocation from the authenticated owner browser.
   * @param ctx - invocation Context.
   * @returns the Peer authorized for this call.
   */
  requireBrowser(ctx: Context): PeerScope {
    const call = ctx.invocation
    if (call === undefined || call.signal.aborted || !this.isOwnerBrowser(call.peer)) throw new MailboxError('denied')
    this.sweep()
    return call.peer
  }

  private isOwnerBrowser(peer: PeerScope): boolean {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- principal kinds are extensible in Host assemblies.
    return !this.closed && peer.principal.kind === 'owner' && this.authentication.isAuthenticatedBrowserPeer(peer)
  }

  /** Expiration aborts active leases as well as removing unclaimed selections. */
  private sweep(): void {
    for (const [id, grant] of this.grants) {
      if (performance.now() >= grant.expires) this.remove(id, grant)
    }
  }
  private remove(id: string, grant: Grant): void {
    clearTimeout(grant.timer)
    grant.cancel.abort()
    this.grants.delete(id)
    for (const [key, selection] of this.selections) {
      if (selection.grant === grant) this.selections.delete(key)
    }
  }

  /**
 * Authorize an exact owner-selected route.
 * @param ctx - invocation Context.
 * @param route - selected operation and Sessions.
 * @returns an expiring handle bound to the browser Peer.
 */
  grant(ctx: Context, route: MailboxRoute): string {
    const peer = this.requireBrowser(ctx)
    if (!route.target || route.target.length > 256
      || route.action === 'send' && (!route.source || route.source.length > 256 || route.source === route.target)) throw new MailboxError('denied')
    if (this.grants.size >= 32) throw new MailboxError('denied')
    const handle = randomUUID()
    const timer = setTimeout(() => {
      const current = this.grants.get(handle)
      if (current) this.remove(handle, current)
    }, 30_000)
    timer.unref()
    this.grants.set(handle, {
      peer, route: Object.freeze({ ...route }), cancel: new AbortController(), expires: performance.now() + 30_000, timer,
    })
    return handle
  }

  /**
 * Freeze an operation within its authorized route.
 * @param ctx - invocation Context.
 * @param handle - issued route handle.
 * @param operation - selected operation body.
 * @returns its single-use selection handle.
 */
  prepare(ctx: Context, handle: string, operation: MailboxOperation): string {
    const peer = this.requireBrowser(ctx)
    const grant = this.grants.get(handle)
    if (grant === undefined || grant.peer !== peer || grant.route.action !== operation.action || this.selections.size >= 64) {
      throw new MailboxError('denied')
    }
    if (operation.action === 'send' && (operation.requestId.length === 0 || operation.requestId.length > 256
      || Buffer.byteLength(operation.text, 'utf8') > 16_384)) throw new MailboxError('denied')
    if (operation.action === 'ack' && (!operation.id || operation.id.length > 256)) throw new MailboxError('denied')
    let selection: Parameters<HostMailboxAdapter['selections']['issue']>[1]
    if (operation.action === 'send' && grant.route.action === 'send') {
      selection = { ...grant.route, requestId: operation.requestId, text: operation.text }
    } else if (operation.action === 'ack') {
      selection = { action: 'ack', target: grant.route.target, id: brandString<MailboxId>(operation.id) }
    } else {
      selection = { action: 'inbox', target: grant.route.target }
    }
    const token = this.adapter.selections.issue(ctx, selection, grant.cancel.signal, grant.expires)
    const key = randomUUID()
    this.selections.set(key, { grant, token })
    return key
  }

  /**
 * Consume the selection before starting any asynchronous operation.
 * @param ctx - invocation Context.
 * @param handle - unclaimed selection handle.
 * @returns the current inbox or the durable receipt.
 */
  async execute(ctx: Context, handle: string): ReturnType<HostMailboxAdapter['execute']> {
    const peer = this.requireBrowser(ctx)
    const selected = this.selections.get(handle)
    if (selected === undefined || selected.grant.peer !== peer || selected.grant.cancel.signal.aborted) {
      throw new MailboxError('denied')
    }
    this.selections.delete(handle)
    let result: Awaited<ReturnType<HostMailboxAdapter['execute']>>
    try { result = await this.adapter.execute(ctx, selected.token) } catch (error) {
      this.requireBrowser(ctx)
      if (this.isRevoked(selected.grant)) throw new MailboxError('denied')
      throw error
    }
    this.sweep()
    if (this.isRevoked(selected.grant) || !this.isOwnerBrowser(peer) || ctx.invocation?.signal.aborted) {
      if (selected.grant.route.action !== 'inbox') throw new MailboxOutcomeUnavailableError()
      throw new MailboxError('denied')
    }
    return result
  }

  private isRevoked(grant: Grant): boolean { return grant.cancel.signal.aborted }

  /**
 * Cancel outstanding selections and leases for the route.
 * @param ctx - invocation Context.
 * @param handle - issued route handle.
 */
  revoke(ctx: Context, handle: string): void {
    const peer = this.requireBrowser(ctx)
    const grant = this.grants.get(handle)
    if (grant?.peer === peer) this.remove(handle, grant)
  }

  /** Host unload invalidates all outstanding browser grants. */
  close(): void {
    this.closed = true
    for (const [id, grant] of this.grants) this.remove(id, grant)
  }
}
