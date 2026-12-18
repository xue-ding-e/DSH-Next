/** A custom route's last successful model listing and its refresh lifetime. */
import { LlmError, type LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { withModelListing } from './config.ts'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { listEndpointModels } from './discovery.ts'

type Profile = ResolvedPiAiProviderProfile
type Discovery = NonNullable<Profile['modelDiscovery']>

interface ActiveListing {
  readonly profile: Profile
  readonly discovery: Discovery
  readonly abort: AbortController
  initial: Promise<void> | undefined
  timer?: ReturnType<typeof setTimeout>
  listed?: readonly LlmDiscoveredModel[]
  effective?: Profile
  failing: boolean
}

interface ListingDependencies {
  key: (provider: string, profile: Profile) => Promise<string | undefined>
  changed: (provider: string) => void
  warn: (message: string) => void
}

/** Owns one refresh chain per effective custom provider profile. */
export class LiveModelCatalogs {
  private readonly active = new Map<string, ActiveListing>()
  private readonly pending = new Set<Promise<void>>()
  private materialized: { base: ReadonlyMap<string, Profile>; profiles: ReadonlyMap<string, Profile> } | undefined

  /** @param dependencies - Host credential resolution, change notification, and diagnostics. */
  constructor(private readonly dependencies: ListingDependencies) {}

  /**
   * Reconcile the active refresh chains with the effective routes.
   * @param profiles - current validated profiles, including unlisted routes.
   */
  sync(profiles: ReadonlyMap<string, Profile>): void {
    const invalidated: string[] = []
    for (const [provider, listing] of this.active) {
      if (profiles.get(provider) === listing.profile) continue
      this.stop(provider, listing)
      if (listing.effective !== undefined && profiles.has(provider)) invalidated.push(provider)
    }
    for (const [provider, profile] of profiles) {
      if (profile.modelDiscovery !== undefined && profile.piProvider !== undefined && !this.active.has(provider)) {
        this.start(profile, profile.modelDiscovery)
      }
    }
    for (const provider of invalidated) this.notify(provider)
  }

  /**
   * Read the immutable runtime profiles for one configuration.
   * @param base - configured profiles, which also supply the initial catalog.
   * @returns those profiles overlaid with any listings for their exact configuration.
   */
  profiles(base: ReadonlyMap<string, Profile>): ReadonlyMap<string, Profile> {
    if (this.materialized?.base === base) return this.materialized.profiles
    const profiles = new Map(base)
    for (const [provider, listing] of this.active) {
      if (base.get(provider) === listing.profile && listing.effective !== undefined) {
        profiles.set(provider, listing.effective)
      }
    }
    this.materialized = { base, profiles }
    return profiles
  }

  /**
   * Wait for a route's first listing before attempting to use its catalog.
   * @param profile - current profile, or undefined for an unregistered route.
   * @param signal - abandons this waiter without aborting the shared listing.
   * @returns the wait while the initial load is pending, otherwise undefined.
   */
  wait(profile: Profile | undefined, signal?: AbortSignal): Promise<void> | undefined {
    if (profile === undefined) return undefined
    const listing = this.active.get(profile.provider)
    if (listing?.profile !== profile || listing.initial === undefined) return undefined
    return signal === undefined ? listing.initial : waitForListing(listing.initial, signal)
  }

  /**
   * Drop listings tied to an updated credential and immediately resolve the new credential.
   * @param ref - credential reference reported by the credential service.
   */
  credentialChanged(ref: string): void {
    for (const [provider, listing] of [...this.active]) {
      if (listing.profile.apiKeyEnv !== ref) continue
      this.stop(provider, listing)
      this.start(listing.profile, listing.discovery)
      this.notify(provider)
    }
  }

  /**
   * Stop automatic discovery and abort every active listing.
   * @returns completion of all refresh work admitted before disposal.
   */
  async dispose(): Promise<void> {
    for (const [provider, listing] of this.active) this.stop(provider, listing)
    await Promise.allSettled(this.pending)
  }

  private start(profile: Profile, discovery: Discovery): void {
    const listing: ActiveListing = { profile, discovery, abort: new AbortController(), initial: undefined, failing: false }
    this.active.set(profile.provider, listing)
    listing.initial = this.refresh(listing)
  }

  private stop(provider: string, listing: ActiveListing): void {
    this.active.delete(provider)
    this.materialized = undefined
    clearTimeout(listing.timer)
    listing.abort.abort()
  }

  private refresh(listing: ActiveListing): Promise<void> {
    const task = this.load(listing).finally(() => {
      this.pending.delete(task)
      listing.initial = undefined
      if (!listing.abort.signal.aborted) {
        listing.timer = setTimeout(() => { void this.refresh(listing) }, listing.discovery.refreshIntervalMs)
        listing.timer.unref()
      }
    })
    this.pending.add(task)
    return task
  }

  private async load(listing: ActiveListing): Promise<void> {
    const { profile, discovery, abort } = listing
    const { provider } = profile
    using limit = deadline(abort.signal, discovery.timeoutMs, 'MODEL_DISCOVERY_TIMEOUT')
    try {
      const models = await listEndpointModels(discovery.baseURL, discovery.api, limit.signal, undefined, () => ({
        headers: profile.headers,
        resolveApiKey: () => this.dependencies.key(provider, profile),
      }))
      if (abort.signal.aborted) return
      limit.signal.throwIfAborted()
      if (deepEqualJson(models, listing.listed)) {
        listing.failing = false
        return
      }
      listing.effective = withModelListing(profile, discovery, models)
      listing.listed = models
      listing.failing = false
    } catch (error) {
      if (abort.signal.aborted || listing.failing) return
      listing.failing = true
      const reason = String(limit.signal.aborted ? limit.signal.reason : error)
      this.dependencies.warn(`llm-pi-ai: model discovery for "${provider}" failed (${reason}); check the endpoint and credentials`)
      if (listing.listed !== undefined || profile.piProvider?.getModels().length !== 0) return
      listing.effective = {
        ...profile,
        discoveryError: new LlmError(`Model discovery for "${provider}" failed: ${reason}`, 'DISCOVERY_FAILED'),
      }
    }
    this.materialized = undefined
    this.notify(provider)
  }

  private notify(provider: string): void {
    try { this.dependencies.changed(provider) }
    catch (error) { this.dependencies.warn(`llm-pi-ai: model catalog notification for "${provider}" failed: ${String(error)}`) }
  }
}

async function waitForListing(initial: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => { cancelled.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  try { await Promise.race([initial, cancelled.promise]) }
  finally { signal.removeEventListener('abort', abort) }
}
