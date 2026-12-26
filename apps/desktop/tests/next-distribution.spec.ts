/** Pure packaging inputs and identity must work before workspace runtime libraries are built. */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { NEXT_DESKTOP_IDENTITY, nextDesktopDistribution } from '../src/next-distribution.ts'
import { nextDesktopPackageEnvironment } from '../scripts/next-package-environment.mjs'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'
import { desktopBuildVersionChannel } from '../scripts/desktop-build-version.mjs'

const productManifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }
const productVersion = productManifest.version
const channel = desktopBuildVersionChannel(productVersion)

const manifest = () => ({ name: NEXT_DESKTOP_IDENTITY.packageName, productName: NEXT_DESKTOP_IDENTITY.productName,
  dshDesktopAppId: NEXT_DESKTOP_IDENTITY.appId, version: productVersion, dshDesktopUpdateChannel: channel,
  dshNext: { schemaVersion: 1, repository: NEXT_DESKTOP_IDENTITY.repository,
    repositoryId: NEXT_DESKTOP_IDENTITY.repositoryId, updateMode: 'auto' } })

describe('Next package identity', () => {
  it('leaves wholly unmarked official packages unchanged, but refuses partially marked Next packages', () => {
    expect(nextDesktopDistribution({ name: '@deepseek-ai/dsh-desktop', productName: 'DeepSeek Harness' })).toBeUndefined()
    expect(nextDesktopDistribution(manifest())).toEqual({ channel, updateMode: 'auto' })
    for (const value of [
      { name: NEXT_DESKTOP_IDENTITY.packageName }, { dshDesktopAppId: NEXT_DESKTOP_IDENTITY.appId },
      { ...manifest(), dshNext: undefined }, { ...manifest(), productName: 'DeepSeek Harness' },
    ]) expect(() => nextDesktopDistribution(value)).toThrow(/identity/u)
  })

  it('removes the complete set of process-local Git config overrides', () => {
    const environment = nextDesktopPackageEnvironment({
      Path: 'toolchain',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.example.invalid.extraheader',
      GIT_CONFIG_VALUE_0: 'fixture',
      GIT_CONFIG_PARAMETERS: 'fixture',
    })
    expect(environment.Path).toBe('toolchain')
    expect(Object.keys(environment).filter(name => name.startsWith('GIT_CONFIG_'))).toEqual([])
  })

  it.each([['linux', 'x64'], ['win32', 'arm64']] as const)(
    'rejects an unsupported Next feed target %s %s', (platform, arch) => {
      expect(() => createElectronBuilderConfig(nextDesktopPackageEnvironment({}), platform, arch))
        .toThrow(/unsupported distribution target/u)
    },
  )

  it.each([['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']] as const)(
    'builds an independent unsigned %s %s distribution with the GitHub update feed', (platform, arch) => {
      const environment = nextDesktopPackageEnvironment({ DSH_DESKTOP_APP_ID: 'com.deepseek.harness',
        DOWNLOAD_TEST_ORIGIN: 'https://upstream.invalid', GH_TOKEN: 'synthetic-not-a-credential' })
      const config = createElectronBuilderConfig(environment, platform, arch)
      expect(config.appId).toBe(NEXT_DESKTOP_IDENTITY.appId)
      expect(config.productName).toBe(NEXT_DESKTOP_IDENTITY.productName)
      expect(config.nsis.guid).toBe(NEXT_DESKTOP_IDENTITY.installerGuid)
      expect(config.protocols[0].schemes).toEqual(['dsh-next'])
      expect(config.artifactName).toBe('dsh-next-${version}-${os}-${arch}-unsigned.${ext}')
      expect(config.publish).toEqual([{ provider: 'github', owner: 'xue-ding-e', repo: 'DSH-Next', releaseType: 'prerelease', channel }])
      expect(config.files).toContain('lib/next-cli-entry.js')
      expect(config.files).toContain(`lib/native/${platform}-${arch}/shared-texture-ingress.node`)
      expect(config.files).toContain(`lib/native/${platform}-${arch}/frame-forwarding.node`)
      expect(config.extraMetadata).toMatchObject(manifest())
      expect(nextDesktopDistribution(config.extraMetadata)).toEqual({ channel, updateMode: 'auto' })
      expect(environment.GH_TOKEN).toBeUndefined()
    }, 20_000,
  )
})
