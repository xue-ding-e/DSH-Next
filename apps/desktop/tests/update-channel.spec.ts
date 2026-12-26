import { expect, it } from 'vitest'
import { nextDesktopUpdateChannel } from '../src/update-channel.ts'

it.each([
  ['0.4.0-alpha.2.20261226.1', 'alpha'],
  ['0.2.2-rc.5.20261119.35', 'rc'],
  ['0.2.3-alpha.3.20261130.36', 'alpha'],
  ['0.2.2-rc.5.20261119.35+abc', 'rc'],
  ['0.2.3', 'latest'],
])('reads the sealed version channel for %s', (version, channel) => {
  expect(nextDesktopUpdateChannel(version, channel)).toBe(channel)
})

it.each([
  ['0.2.3-alpha.3', 'rc'],
  ['0.4.0-alpha.2', 'develop'],
  ['0.2.3-alpha.3', 'stable'],
  ['0.2.3-alpha.3', 'nightly'],
  ['0.2.3-alpha.3', 'latest'],
  ['0.2.3-alpha.3', '3'],
  ['0.2.3-3', '3'],
  ['0.2.3', 'alpha'],
  ['invalid', 'latest'],
  [undefined, 'rc'],
])('rejects invalid Next version or channel pairing (%s, %s)', (version, channel) => {
  expect(() => nextDesktopUpdateChannel(version, channel)).toThrow(/channel/u)
})
