/**
 * File-reference discovery seam shared by host-backed user interfaces.
 *
 * @module @deepseek-ai/dsh-file-reference
 */

import { type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAbsolute, normalize, sep } from 'node:path'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'

import type { FileReferenceCandidate } from './types.ts'

import { formatFileMention } from './grammar.ts'
export { activeAtToken, formatFileMention } from './grammar.ts'
export type { ActiveAtToken, FileReferenceCandidate } from './types.ts'

/** Model guidance for path-only references selected by a user interface. */
export const FILE_REFERENCE_PROMPT = 'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.'

declare module '@deepseek-ai/cordis' {
  interface Context {
    fileReferences: FileReferenceService
  }
}

/**
 * Host capability for cancellable file-reference discovery. The seam owns the
 * `fileReferences` Remote namespace, so every provider exports it.
 */
export abstract class FileReferenceService extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'fileReferences')
  }

  /**
   * Capture the provider's current discovery scope for an authorized Agent.
   * @param _agent - exact active Agent.
   * @returns a final synchronous guard; unsupported providers refuse path drops.
   */
  captureScope(_agent: Agent): () => boolean {
    return () => false
  }

  /**
   * Capture the identity of a provider-issued candidate.
   * @param _agent - authorized Agent used to list the candidate.
   * @param _candidate - candidate returned by list.
   * @returns a final synchronous guard; unsupported providers refuse path drops.
   */
  captureCandidate(_agent: Agent, _candidate: FileReferenceCandidate): () => boolean {
    return () => false
  }

  /**
   * List candidates confined to the Session's current working directory.
   * Providers that cannot enforce this scope return no candidates.
   * @param _agent - target Agent.
   * @param _query - path text following `@` or `@"`.
   * @param _signal - caller cancellation.
   * @returns path-only candidates in the current directory.
   */
  listWorkingDirectory(_agent: Agent, _query: string, _signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    return Promise.resolve([])
  }

  /**
   * List candidates from the working directory and confirmed Session roots.
   * @param agent - target Agent whose Session supplies the discovery scope.
   * @param query - path text following `@` or `@"`.
   * @param signal - caller cancellation.
   * @returns deterministic path-only candidates.
   */
  abstract list(
    agent: Agent,
    query: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]>

  /**
   * Resolve a path-only drag through both Sessions' current file discovery scopes.
   * No file bytes are read, uploaded, or granted additional tool access.
   * @param agent - destination Agent authorized by the Gateway.
   * @param sourceSessionId - origin identity, authorized before its Agent lookup.
   * @param path - absolute source path; never rebound relative to the destination.
   * @param kind - expected entry kind from the source listing.
   * @param signal - cancellation before any result is staged by the caller.
   * @returns one current path-only candidate; later reads remain normal tool operations.
   */
  @Remote
  async resolveDrop(
    agent: Agent,
    sourceSessionId: SessionId,
    path: string,
    kind: 'file' | 'directory',
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate> {
    const unavailable = (): RemoteError => new RemoteError('file-reference/unavailable', 'File reference is unavailable.', {})
    const principal = principalOf(this.ctx.invocation)
    const scopeChecks: Array<() => boolean> = []
    const check = (): void => {
      signal.throwIfAborted()
      this.ctx.invocation?.peer.signal.throwIfAborted()
      if (principal !== undefined) {
        const access = this.ctx.get('remoteAccess')
        const grants = [
          { id: sourceSessionId, action: 'fileReferences/list' as const },
          { id: agent.id, action: 'fileReferences/list' as const },
          { id: agent.id, action: 'session/prompt' as const },
          { id: agent.id, action: 'fileReferences/resolveDrop' as const },
        ]
        if (access === undefined || grants.some(({ id, action }) =>
          access.decide({ principal, action, resources: [{ kind: 'session', id }] }).kind !== 'allow')) throw unavailable()
      }
      // No provider metadata is inspected after a known resource denial.
      try { if (scopeChecks.some(valid => !valid())) throw unavailable() }
      catch (_error) {
        // A provider with a withdrawn scope cannot authorize the drop.
        throw unavailable()
      }
    }
    check()
    if (!isAbsolute(path) || Buffer.byteLength(path, 'utf8') > 32768 || path.includes('\0')
      || (sep === '/' && path.includes('\\')) || path.split(/[\\/]/u).includes('..')) throw unavailable()
    const absolute = normalize(path).replaceAll('\\', '/')
    if (formatFileMention({ path: absolute, kind }, false) === undefined) throw unavailable()
    let source: Agent | undefined
    try {
      // The registered Agent lookup is the same trusted resolver used by the Gateway.
      source = sourceSessionId === agent.id ? agent : await this.ctx.get('typert')?.lookups.get('agent')?.resolve(sourceSessionId) as Agent | undefined
    } catch (_error) {
      // Lookup failures must not disclose a source Session's state.
      check()
      throw unavailable()
    }
    check()
    if (source === undefined) throw unavailable()
    // Keep both provider-owned scope generations through the whole two-sided
    // lookup. A source grant can expire while the destination is awaiting I/O.
    try { scopeChecks.push(this.captureScope(source), this.captureScope(agent)) }
    catch (_error) {
      // Scope capture may fail when a provider unloads during lookup.
      throw unavailable()
    }
    check()
    for (const current of [source, agent]) {
      let candidates: FileReferenceCandidate[]
      try { candidates = await this.ctx.fileReferences.list(current, absolute, signal) }
      catch (_error) {
        // Filesystem and provider failures return the same path refusal.
        check()
        throw unavailable()
      }
      check()
      const candidate = candidates.find(candidate => candidate.path === absolute && candidate.kind === kind)
      if (candidate === undefined) throw unavailable()
      try { scopeChecks.push(this.captureCandidate(current, candidate)) }
      catch (_error) {
        // A stale candidate conveys no authority.
        throw unavailable()
      }
      check()
    }
    check()
    return { path: absolute, kind }
  }

  /**
   * Remote face of {@link FileReferenceService.list}, exported as `fileReferences/list`.
   * @param agent - target agent resolved from the Session identity on the wire.
   * @param query - path text following `@` or `@"`.
   * @param signal - caller cancellation.
   * @returns deterministic path-only candidates from the active provider.
   */
  @Remote('list')
  remoteList(
    agent: Agent,
    query: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]> {
    const principal: { readonly kind: string } | undefined = principalOf(this.ctx.invocation)
    return principal === undefined || principal.kind === 'owner'
      ? this.list(agent, query, signal)
      : this.listWorkingDirectory(agent, query, signal)
  }
}

export default FileReferenceService
