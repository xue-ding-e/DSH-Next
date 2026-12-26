import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { LiveModelCatalogs } from '../src/live-catalog.ts'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

const provider = 'live-gateway'
const baseURL = 'http://gateway.test/v1'
const refreshIntervalMs = 1_000
const gateway: LlmPiAi.PiAiProviderProfile = {
  api: 'openai-completions',
  baseURL,
  headers: { Authorization: 'Bearer fixture' },
  modelDiscovery: { refreshIntervalMs },
}

function listing(...data: object[]): Response {
  return Response.json({ data })
}

async function boot(profile: LlmPiAi.PiAiProviderProfile, fetchModels: typeof fetch, keys?: Record<string, string>) {
  vi.stubGlobal('fetch', fetchModels)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  })
  await ctx.plugin(LlmRuntime)
  if (keys !== undefined) await ctx.plugin(MemoryCredentials, keys)
  const config = await liveConfig(ctx, LlmPiAi, { providers: { [provider]: profile } })
  return { ctx, config }
}

afterEach(() => { vi.useRealTimers() })

describe('custom endpoint model discovery', () => {
  it('uses one initial listing for concurrent reads, routes discovered models, and keeps configured metadata', async () => {
    const seen = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<Response>()
    const fetchModels = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe(baseURL + '/models')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture')
      seen.resolve(undefined)
      return reply.promise
    })
    const models = [{ id: 'stable', name: 'My stable model', maxTokens: 800 }, { id: 'retired' }]
    const { ctx } = await boot({ ...gateway, models }, fetchModels)
    const routeList = ctx.llm.listModels(provider)
    const modelInfo = ctx.llm.resolveModelInfo(provider, 'new')
    try {
      await seen.promise
      expect(fetchModels).toHaveBeenCalledTimes(1)
    } finally {
      reply.resolve(listing(
        { id: 'stable', display_name: 'Stable', max_output_tokens: 4_096 },
        {
          id: 'new', display_name: 'New model', type: 'chat',
          context_window: 1_048_576, max_output_tokens: 131_072,
          modalities: { input: ['text', 'image', 'audio'] },
          reasoning_levels: ['low', 'high', 'max'],
        },
        { id: 'embeddings', type: 'embedding' },
      ))
    }
    await expect(routeList).resolves.toEqual([
      { provider, id: 'stable', name: 'My stable model', inputModalities: ['text'] },
      { provider, id: 'new', name: 'New model', inputModalities: ['text', 'image'] },
    ])
    const info = await modelInfo
    expect(info).toMatchObject({ inputModalities: ['text', 'image'], context: { contextWindow: 1_048_576 } })
    expect(info.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'high', 'max'])
    expect(info.defaultMaxTokens).toBeUndefined()
    await expect(ctx.llm.resolveModelInfo(provider, 'stable')).resolves.toMatchObject({ defaultMaxTokens: 800 })
    await expect(ctx.llm.resolveModelInfo(provider, 'retired')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
  })

  it('refreshes advertised levels and images while respecting explicit model overrides', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const published = { modalities: { input: ['text', 'image'] }, reasoning_levels: ['low', 'high'] }
    const fetchModels = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(listing({ id: 'manual', ...published }, { id: 'auto', ...published }))
      .mockResolvedValueOnce(listing({ id: 'manual', ...published }, { id: 'auto', reasoning_levels: ['medium'] }))
    const { ctx } = await boot({
      ...gateway, models: [{ id: 'manual', input: ['text'], reasoningEfforts: false }],
    }, fetchModels)
    const info = (id: string) => ctx.llm.resolveModelInfo(provider, id)
    expect((await info('manual')).reasoning).toBeUndefined()
    expect((await info('manual')).inputModalities).toEqual(['text'])
    expect((await info('auto')).reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'high'])
    expect((await info('auto')).inputModalities).toEqual(['text', 'image'])
    await vi.advanceTimersByTimeAsync(refreshIntervalMs)
    expect((await info('auto')).reasoning?.efforts.map(effort => effort.id)).toEqual(['medium'])
    expect((await info('auto')).inputModalities).toEqual(['text'])
    expect((await info('manual')).reasoning).toBeUndefined()
  })

  it('publishes subsequent listings, retains the last success on error, and accepts an empty listing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fetchModels = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(listing({ id: 'first' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(listing({ id: 'second' }))
      .mockResolvedValueOnce(listing({ id: 'second' }))
      .mockResolvedValueOnce(listing())
    const { ctx } = await boot(gateway, fetchModels)
    const changes: string[] = []
    ctx.on('llm/models-updated', (route) => { changes.push(route) })
    const ids = async () => (await ctx.llm.listModels(provider)).map(model => model.id)
    expect(await ids()).toEqual(['first'])
    const before = changes.length
    await vi.advanceTimersByTimeAsync(refreshIntervalMs)
    expect(await ids()).toEqual(['first'])
    expect(changes).toHaveLength(before)
    await vi.advanceTimersByTimeAsync(refreshIntervalMs)
    expect(await ids()).toEqual(['first'])
    expect(changes).toHaveLength(before)
    await vi.advanceTimersByTimeAsync(refreshIntervalMs)
    expect(await ids()).toEqual(['second'])
    expect(changes.slice(before)).toEqual([provider])
    await vi.advanceTimersByTimeAsync(refreshIntervalMs)
    expect(changes).toHaveLength(before + 1)
    await vi.advanceTimersByTimeAsync(refreshIntervalMs)
    expect(await ids()).toEqual([])
    expect(changes.slice(before)).toEqual([provider, provider])
  })

  it('serves the configured model on a cold failure and reports failure when no catalog is available', async () => {
    const fetchModels = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 503 }))
    const { ctx, config } = await boot({ ...gateway, models: [{ id: 'fallback' }] }, fetchModels)
    await expect(ctx.llm.listModels(provider)).resolves.toEqual([
      { provider, id: 'fallback', name: 'fallback', inputModalities: ['text'] },
    ])
    await config.replace({ providers: { [provider]: gateway } })
    await expect(ctx.llm.listModels(provider)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it('aborts the replaced endpoint and ignores its late result', async () => {
    const original = Promise.withResolvers<Response>()
    const requested = Promise.withResolvers<AbortSignal>()
    const changedEndpoint = 'http://alternate.test/v1'
    const fetchModels = vi.fn<typeof fetch>(async (input, init) => {
      if (input === changedEndpoint + '/models') return listing({ id: 'kept' })
      if (init?.signal === undefined || init.signal === null) throw new Error('expected a cancellable listing')
      requested.resolve(init.signal)
      return original.promise
    })
    const { ctx, config } = await boot(gateway, fetchModels)
    try {
      const first = await requested.promise
      await config.replace({ providers: { [provider]: { ...gateway, baseURL: changedEndpoint } } })
      expect(first.aborted).toBe(true)
      await expect(ctx.llm.listModels(provider)).resolves.toEqual([
        { provider, id: 'kept', name: 'kept', inputModalities: ['text'] },
      ])
    } finally {
      original.resolve(listing({ id: 'withdrawn' }))
    }
    await expect(ctx.llm.resolveModelInfo(provider, 'withdrawn')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
  })

  it('scopes the listing to the named credential and replaces it when the reference changes', async () => {
    const ref = credentialRef('GATEWAY_CATALOG_TEST_KEY')
    const fetchModels = vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization')
      if (auth === 'Bearer first-key') return listing({ id: 'first-account-model' })
      if (auth === 'Bearer second-key') return listing({ id: 'second-account-model' })
      return new Response(null, { status: 401 })
    })
    const { ctx } = await boot({ ...gateway, apiKeyEnv: ref }, fetchModels, { [ref]: 'first-key' })
    const ids = async () => (await ctx.llm.listModels(provider)).map(model => model.id)
    expect(await ids()).toEqual(['first-account-model'])
    await ctx.credentials.set(credentialRef('UNRELATED_KEY'), 'unrelated')
    expect(fetchModels).toHaveBeenCalledTimes(1)
    await ctx.credentials.set(ref, 'second-key')
    expect(await ids()).toEqual(['second-account-model'])
    await ctx.credentials.unset(ref)
    expect(await ids()).toEqual([])
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })

  it('times out the first listing without aborting it when one waiter cancels', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const requested = Promise.withResolvers<AbortSignal>()
    const fetchModels = vi.fn<typeof fetch>(async (_input, init) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) throw new Error('expected a cancellable listing')
      requested.resolve(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('listing aborted')) }, { once: true })
      })
    })
    const { ctx } = await boot({
      ...gateway,
      models: [{ id: 'fallback' }],
      modelDiscovery: { timeoutMs: 500, refreshIntervalMs },
    }, fetchModels)
    const fetchSignal = await requested.promise
    const waiter = new AbortController()
    const cause = new Error('abandoned model lookup')
    const cancelled = expect(ctx.llm.resolveModelInfo(provider, 'fallback', waiter.signal)).rejects.toBe(cause)
    waiter.abort(cause)
    await cancelled
    expect(fetchSignal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(fetchSignal.aborted).toBe(true)
    await expect(ctx.llm.listModels(provider)).resolves.toEqual([
      { provider, id: 'fallback', name: 'fallback', inputModalities: ['text'] },
    ])
  })

  it('retains a successful listing when an observer throws and invalidates it when its profile changes', async () => {
    const response = Promise.withResolvers<Response>()
    const fetchModels = vi.fn<typeof fetch>().mockReturnValue(response.promise)
    vi.stubGlobal('fetch', fetchModels)
    const profiles = resolveProfiles({ [provider]: gateway })
    const warn = vi.fn<(message: string) => void>()
    const changed = vi.fn<() => void>().mockImplementation(() => { throw new Error('observer failed') })
    const catalog = new LiveModelCatalogs({ key: async () => undefined, changed, warn })
    try {
      catalog.sync(profiles)
      catalog.sync(profiles)
      expect(catalog.wait(undefined)).toBeUndefined()
      expect(catalog.profiles(profiles).get(provider)).toBe(profiles.get(provider))
      response.resolve(listing({ id: 'available' }))
      await catalog.wait(profiles.get(provider))
      expect(fetchModels).toHaveBeenCalledTimes(1)
      expect(catalog.profiles(profiles).get(provider)?.piProvider?.getModels().map(model => model.id)).toEqual(['available'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('observer failed'))

      const updated = resolveProfiles({
        [provider]: { ...gateway, modelDiscovery: false, models: [{ id: 'fallback' }] },
      })
      catalog.sync(updated)
      expect(changed).toHaveBeenCalledTimes(2)
      expect(catalog.profiles(updated).get(provider)?.piProvider?.getModels().map(model => model.id)).toEqual(['fallback'])
    } finally {
      response.resolve(listing())
      await catalog.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('rejects discovery on an installed catalog route and leaves static providers offline', async () => {
    const fetchModels = vi.fn<typeof fetch>()
    const { ctx, config } = await boot({ ...gateway, modelDiscovery: false, models: [{ id: 'pinned' }] }, fetchModels)
    await expect(ctx.llm.listModels(provider)).resolves.toHaveLength(1)
    await expect(config.replace({ providers: { openai: gateway } })).rejects.toThrow(/modelDiscovery requires a custom route/)
    expect(fetchModels).not.toHaveBeenCalled()
  })

  it.each([{ refreshIntervalMs: 0 }, { timeoutMs: 1.5 }])('reports invalid discovery timing as a configuration error (%j)', (modelDiscovery) => {
    expect(() => resolveProfiles({ [provider]: { ...gateway, modelDiscovery } }))
      .toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }))
  })
})
