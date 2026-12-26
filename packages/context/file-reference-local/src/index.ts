/**
 * Implementation of `ctx.fileReferences` over the checkout a Session's tool calls target: the Harness host's own
 * filesystem, or the selected execution host through the optional `ctx.execHosts` service.
 *
 * @module @deepseek-ai/dsh-file-reference-local
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import { Context, symbols } from '@deepseek-ai/cordis'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import { lstatSync, realpathSync } from 'node:fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ExecHostRegistry, ExecHostRunner } from '@deepseek-ai/dsh-exec-host'
import FileReferenceService, {
  FILE_REFERENCE_PROMPT,
  type FileReferenceCandidate,
} from '@deepseek-ai/dsh-file-reference'
import {
  DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
  DEFAULT_FILE_SEARCH_MAX_ENTRIES,
  DEFAULT_FILE_SEARCH_MAX_RESULTS,
  WorkspaceFileSearch,
  readLocalWorkspace,
  type FileSearchConfig,
  type WorkspaceReader,
} from './search.ts'
import { listWorkspaceEntries, workspaceEntriesSchema, type WorkspaceReadRequest } from './list-workspace-entries.ts'

export type { FileSearchConfig } from './search.ts'

/** File-reference discovery configuration. */
export interface Config {
  /** Maximum ranked candidates returned for one query. */
  maxResults?: number
  /** Maximum indexed files and directories per agent workspace. */
  maxEntries?: number
  /** Directory basenames never traversed or offered. */
  excludedDirectories?: string[]
}

type DiscoveryScope = 'working-directory' | 'confirmed-roots'

interface DirectorySearches {
  readonly host?: string
  readonly key: string
  readonly searches: Map<string, WorkspaceFileSearch>
}

/**
 * Owner of the file-reference discovery service. Candidates come from the checkout the Session's tool calls target:
 * its working directory on the Harness host, or the directory of the execution host its last `workspace-root/change`
 * selected.
 */
export class LocalFileReferenceService extends FileReferenceService {
  static inject = ['agents', 'workingDirectory']
  static Config: z<Config> = z.object({
    maxResults: z.number().step(1).min(1).default(DEFAULT_FILE_SEARCH_MAX_RESULTS),
    maxEntries: z.number().step(1).min(1).default(DEFAULT_FILE_SEARCH_MAX_ENTRIES),
    excludedDirectories: z.array(z.string()).default([...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES]),
  })

  private readonly candidateChecks = new WeakMap<FileReferenceCandidate, { agent: Agent; valid: () => boolean }>()
  private readonly config: FileSearchConfig
  private readonly searches = new Map<Agent, Map<DiscoveryScope, DirectorySearches>>()
  private execHostRead: {
    readonly execHosts: ExecHostRegistry
    readonly run: ExecHostRunner<WorkspaceReadRequest, FileReferenceCandidate[]>
  } | undefined
  /** Reads in flight on either machine; the plugin's disposal waits for them. */
  private readonly reads = new Set<Promise<FileReferenceCandidate[]>>()
  private readonly promptFibers = new Map<Agent, ReturnType<Context['inject']>>()
  private readonly promptDisposals = new Set<Promise<void>>()
  /** Set when the plugin unloads; a lookup that resumes afterwards starts no read. */
  private unloaded = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this.config = {
      maxResults: config.maxResults ?? DEFAULT_FILE_SEARCH_MAX_RESULTS,
      maxEntries: config.maxEntries ?? DEFAULT_FILE_SEARCH_MAX_ENTRIES,
      excludedDirectories: config.excludedDirectories ?? DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
    }
    validateConfig(this.config)

    const installPrompt = (agent: Agent): ReturnType<Context['inject']> => {
      const existing = this.promptFibers.get(agent)
      if (existing !== undefined) return existing
      const fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.section({
          name: 'context:file-reference',
          order: scope.systemPrompt.getSectionOrder('FILE_REFERENCE'),
          text: FILE_REFERENCE_PROMPT,
          retirement: 'The instructions for context:file-reference no longer apply.',
        })
      })
      this.promptFibers.set(agent, fiber)
      return fiber
    }
    const disposePrompt = (agent: Agent): void => {
      const fiber = this.promptFibers.get(agent)
      if (fiber === undefined) return
      this.promptFibers.delete(agent)
      const task = fiber.dispose().catch((error: unknown) => {
        ctx.logger.warn(`file-reference-local: prompt cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      this.promptDisposals.add(task)
      void task.finally(() => {
        this.promptDisposals.delete(task)
      })
    }
    ctx.inject(['execHosts'], (scope) => {
      this.execHostRead = {
        execHosts: scope.execHosts,
        run: scope.execHosts.define(listWorkspaceEntries, { result: workspaceEntriesSchema }),
      }
      // One registry provides `execHosts` at a time, so its unload clears its own definition.
      scope.effect(() => () => { this.execHostRead = undefined }, 'file-reference-local: execution-host read')
    })
    for (const agent of ctx.agents.list()) installPrompt(agent)
    ctx.on('agent/created', async ({ agent }) => { await installPrompt(agent) })
    ctx.on('agent/disposed', ({ agent }) => {
      for (const { searches } of this.searches.get(agent)?.values() ?? []) {
        for (const search of searches.values()) search.dispose()
      }
      this.searches.delete(agent)
      disposePrompt(agent)
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'tool/result') return
      const agent = ctx.agents.get(session.id)
      if (agent === undefined) return
      for (const { searches } of this.searches.get(agent)?.values() ?? []) {
        for (const search of searches.values()) search.invalidate()
      }
    })
    ctx.effect(() => async () => {
      this.unloaded = true
      for (const scopes of this.searches.values()) {
        for (const { searches } of scopes.values()) {
          for (const search of searches.values()) search.dispose()
        }
      }
      this.searches.clear()
      const promptFibers = [...this.promptFibers.values()]
      this.promptFibers.clear()
      // The disposed searches aborted their reads; each has stopped on its machine once it settles.
      const reads = Promise.allSettled(this.reads)
      try {
        await Promise.all([...promptFibers.map(fiber => fiber.dispose()), ...this.promptDisposals])
      } finally {
        await reads
      }
    }, 'file-reference-local: search cache')
  }

  /** Capture exact live identity and the existing policy owner's confirmed selection, never pending roots. */
  override captureScope(agent: Agent): () => boolean {
    return this.captureDiscoveryScope(agent, 'confirmed-roots')?.valid ?? (() => false)
  }

  private captureDiscoveryScope(agent: Agent, scope: DiscoveryScope) {
    const session = agent.session
    const workingDirectory = agent.ctx.get('workingDirectory')
    if (workingDirectory === undefined || workingDirectory.host(session) !== undefined) return undefined
    const cwd = workingDirectory.get(session)
    const policy = scope === 'confirmed-roots' ? agent.ctx.get('sandboxPolicy') : undefined
    const confirmed = policy?.confirmedRootsOf(session)
    const roots = [...new Set([cwd, ...confirmed?.map(root => root.path) ?? []])]
    const disk = roots.map(rootIdentitySync)
    const fs = identity(agent.ctx.get('fs'))
    const provider = identity(this.ctx.get('fileReferences'))
    const directory = identity(workingDirectory)
    const confirmedStillCurrent = (): boolean => {
      if (scope === 'working-directory') return true
      const currentPolicy = agent.ctx.get('sandboxPolicy')
      if (identity(currentPolicy) !== identity(policy)) return false
      const current = currentPolicy?.confirmedRootsOf(session)
      return confirmed === undefined || confirmed.length === 0 ? (current?.length ?? 0) === 0 : current === confirmed
    }
    const valid = (): boolean => this.ctx.agents.get(agent.id) === agent && agent.session === session
      && identity(this.ctx.get('fileReferences')) === provider
      && identity(agent.ctx.get('workingDirectory')) === directory
      && workingDirectory.host(session) === undefined
      && workingDirectory.get(session) === cwd
      && identity(agent.ctx.get('fs')) === fs
      && confirmedStillCurrent()
      && roots.every((root, index) => rootIdentitySync(root) === disk[index])
    return { cwd, roots, valid }
  }

  /** Retain only genuine list results, including every directory and the leaf identity. */
  override captureCandidate(agent: Agent, candidate: FileReferenceCandidate): () => boolean {
    const captured = this.candidateChecks.get(candidate)
    return captured?.agent === agent ? captured.valid : () => false
  }

  override listWorkingDirectory(agent: Agent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    return this.listInScope(agent, query, signal, 'working-directory')
  }

  /**
   * List candidates of the checkout the agent's tool calls target.
   * @param agent - target agent, whose Session names the checkout.
   * @param query - path text following `@` or `@"`.
   * @param signal - caller cancellation.
   * @returns deterministic path-only candidates, relative to the checkout's directory unless the query is absolute;
   *   none once the plugin has unloaded.
   * @throws the failure of `ctx.workingDirectory.ensure` when no execution host is selected, such as
   *   `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE`.
   * @throws HarnessError `FILE_REFERENCE_HOST_UNAVAILABLE` when no execution-host registry is loaded, or the
   *   registry's own `HarnessError` when the host cannot run the read. Both arise only from a read of the selected
   *   execution host, which a directory query and the first bare query of a checkout need; a bare query of an indexed
   *   checkout answers from its index.
   * @throws the caller's abort reason; a bare query that waits for the first index wraps a reason that is not an
   *   `Error`.
   * @throws `Error` `file search index disposed` when a read the lookup waits for is cancelled: a later lookup found
   *   the agent's directory or execution host changed, the agent was disposed, or the plugin unloaded.
   */
  override list(agent: Agent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    return this.listInScope(agent, query, signal, 'confirmed-roots')
  }

  private async listInScope(
    agent: Agent,
    query: string,
    signal: AbortSignal,
    scope: DiscoveryScope,
  ): Promise<FileReferenceCandidate[]> {
    let host = this.ctx.workingDirectory.host(agent.session)
    if (host === undefined) {
      await this.ctx.workingDirectory.ensure(agent, signal)
      // The plugin can unload while the directory resolves; check before touching ctx or starting a read.
      if (this.unloaded) return []
      // Re-read the selected execution host and directory after awaiting: a concurrent workspace-root/change
      // may have moved the Session while local directory verification was pending.
      host = this.ctx.workingDirectory.host(agent.session)
    }
    signal.throwIfAborted()
    if (host === undefined) {
      return this.listLocal(agent, query, signal, scope)
    }
    const cwd = host.cwd
    const key = JSON.stringify([host.id, cwd])
    let scopes = this.searches.get(agent)
    if (scopes?.get('working-directory')?.key !== key) {
      for (const prior of scopes?.values() ?? []) prior.searches.forEach((search) => { search.dispose() })
      scopes = new Map()
      this.searches.set(agent, scopes)
    }
    let search = scopes.get('working-directory')?.searches.get(cwd)
    if (search === undefined) {
      search = new WorkspaceFileSearch(cwd, this.config, this.tracked(this.hostReader(host.id)))
      scopes.set('working-directory', { key, host: host.id, searches: new Map([[cwd, search]]) })
    }
    const result = await search.list(query, signal)
    if (this.unloaded) return []
    const current = this.ctx.workingDirectory.host(agent.session)
    return current?.id === host.id && current.cwd === cwd ? result : []
  }

  private hostReader(hostId: string): WorkspaceReader {
    return async (request, readSignal) => {
      const defined = this.execHostRead
      if (defined === undefined) {
        throw new HarnessError(
          `file references of execution host ${JSON.stringify(hostId)} are unavailable: no execution host registry is loaded`,
          'FILE_REFERENCE_HOST_UNAVAILABLE',
        )
      }
      try {
        return await defined.run(defined.execHosts.handle(hostId), request, { signal: readSignal, awaitStop: true })
      } catch (error) {
        readSignal.throwIfAborted()
        throw error
      }
    }
  }

  private async listLocal(agent: Agent, query: string, signal: AbortSignal, scope: DiscoveryScope): Promise<FileReferenceCandidate[]> {
    const discovery = this.captureDiscoveryScope(agent, scope)
    if (discovery === undefined || !discovery.valid()) return []
    const { cwd, roots, valid } = discovery
    const key = JSON.stringify(roots)
    let scopes = this.searches.get(agent)
    const remote = scopes?.get('working-directory')
    if (remote?.host !== undefined && scopes !== undefined) {
      for (const current of scopes.values()) current.searches.forEach((search) => { search.dispose() })
      scopes.clear()
    }
    if (scopes === undefined) {
      scopes = new Map()
      this.searches.set(agent, scopes)
    }
    let cached = scopes.get(scope)
    if (cached?.key !== key) {
      cached?.searches.forEach((search) => { search.dispose() })
      const config = { ...this.config, maxEntries: Math.max(1, Math.floor(this.config.maxEntries / roots.length)) }
      const searches = roots.map(root => [root, new WorkspaceFileSearch(root, config, this.tracked(readLocalWorkspace))] as const)
      cached = { key, searches: new Map(searches) }
      scopes.set(scope, cached)
    }
    const candidates = new Map<string, FileReferenceCandidate>()
    for (const [root, search] of cached.searches) {
      // The granted root may have been replaced on disk since confirmation.
      // Do not traverse a symbolic alias or return results from another inode.
      const before = await rootIdentity(root)
      signal.throwIfAborted()
      if (!valid()) return []
      if (before === undefined) continue
      const found = await search.list(query, signal)
      const after = await rootIdentity(root)
      if (after !== before) return []
      signal.throwIfAborted()
      if (!valid()) return []
      for (const candidate of found) {
        // Primary relative spellings stay compatible. Additional roots retain
        // absolute identity so same-named entries never silently rebind to cwd.
        const path = root === cwd || isAbsolute(candidate.path) ? candidate.path : resolve(root, candidate.path).split(sep).join('/')
        const snapshot = candidateIdentitySync(root, resolve(root, candidate.path), candidate.kind)
        if (snapshot === undefined) continue
        const listed = { ...candidate, path }
        this.candidateChecks.set(listed, { agent, valid: () => valid()
          && candidateIdentitySync(root, resolve(root, candidate.path), candidate.kind) === snapshot })
        candidates.set(path, listed)
      }
    }
    if (!valid()) return []
    return [...candidates.values()].filter(candidate => this.captureCandidate(agent, candidate)())
      .slice(0, this.config.maxResults)
  }

  /** Record each read of a reader in {@link reads} until it settles. */
  private tracked(read: WorkspaceReader): WorkspaceReader {
    return (request, signal) => {
      const reading = read(request, signal)
      this.reads.add(reading)
      const settled = (): void => { this.reads.delete(reading) }
      reading.then(settled, settled)
      return reading
    }
  }
}

function validateConfig(config: FileSearchConfig): void {
  if (!Number.isSafeInteger(config.maxResults) || config.maxResults <= 0) {
    throw new Error('file-reference-local: maxResults must be a positive safe integer')
  }
  if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries <= 0) {
    throw new Error('file-reference-local: maxEntries must be a positive safe integer')
  }
  if (config.excludedDirectories.some(name => name.length === 0 || name.includes('/') || name.includes('\\'))) {
    throw new Error('file-reference-local: excludedDirectories entries must be non-empty directory basenames')
  }
}

export default LocalFileReferenceService

/** Compare underlying Cordis provider generations rather than contextual proxy wrappers. */
function identity<T extends object>(service: T | undefined): T | undefined {
  return service === undefined ? undefined : (service as T & { [symbols.original]?: T })[symbols.original] ?? service
}

/** Canonical directory identity, without following a replacement symbolic root. */
async function rootIdentity(root: string): Promise<string | undefined> {
  try {
    const status = await lstat(root)
    if (!status.isDirectory() || status.isSymbolicLink() || await realpath(root) !== resolve(root)) return undefined
    return `${status.dev}:${status.ino}`
  } catch { return undefined }
}

/** Final synchronous metadata check; a changed root never authorizes a stale lookup result. */
function rootIdentitySync(root: string): string | undefined {
  try {
    const status = lstatSync(root)
    if (!status.isDirectory() || status.isSymbolicLink() || realpathSync(root) !== resolve(root)) return undefined
    return `${status.dev}:${status.ino}`
  } catch { return undefined }
}

/** Path metadata only: reject aliases and replacements in every root-to-leaf component. */
function candidateIdentitySync(root: string, path: string, kind: FileReferenceCandidate['kind']): string | undefined {
  try {
    const suffix = relative(root, path)
    if (isAbsolute(suffix) || suffix.split(sep).includes('..')) return undefined
    const components = suffix === '' ? [] : suffix.split(sep)
    let current = resolve(root)
    const identities: string[] = []
    for (let index = 0; index <= components.length; index++) {
      const component = components[index - 1]
      if (component !== undefined) current = resolve(current, component)
      const status = lstatSync(current)
      const leaf = index === components.length
      if (status.isSymbolicLink() || realpathSync(current) !== current
        || (leaf && kind === 'file' ? !status.isFile() : !status.isDirectory())) return undefined
      identities.push(`${status.dev}:${status.ino}`)
    }
    return identities.join('/')
  } catch { return undefined }
}
