/** Exercise anonymous release downloads, update-feed resolution and integrity checks without network access. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { dump } from 'js-yaml'
import { verifyNextReleaseAssets } from '../scripts/verify-next-release-assets.mjs'

const repository = 'example/next'
const sourceSha = 'a'.repeat(40)
const alphaTag = 'v0.2.3-alpha.3.20261130.36'
const bridgeTag = 'v0.2.3-rc.next-alpha.3.20261130.36'
const bytes = Buffer.from([0x4d, 0x5a, 0xff, 0, 7, 1])
const sha256 = createHash('sha256').update(bytes).digest('hex')
const sha512 = createHash('sha512').update(bytes).digest('base64')

function fixture({ tag = alphaTag, rcTag = bridgeTag, channel = 'alpha' } = {}) {
  const release = { repository, sourceSha, tag, rcTag }
  const version = tag.slice(1)
  const filename = `dsh-next-${version}-win-x64-unsigned.exe`
  const url = (asset, assetTag = tag) => `https://github.com/${repository}/releases/download/${assetTag}/${asset}`
  const installer = url(filename)
  const cdn = 'https://release-assets.githubusercontent.com/next/installer?download=temporary'
  const contents = new Map([[url('SHA256SUMS'), `${sha256.toUpperCase()} *${filename}\r\n`]])
  const requested = []
  const stream = payload => new ReadableStream({
    start(controller) {
      controller.enqueue(payload.subarray(0, 2))
      controller.enqueue(payload.subarray(2))
      controller.close()
    },
  })
  const state = { payload: bytes, redirect: cdn }
  function feed(asset, { assetTag = tag, path = filename, size = bytes.length, digest = sha512, legacy = path } = {}) {
    contents.set(url(asset, assetTag), dump({
      version, files: [{ url: path, size, sha512: digest }], path: legacy, sha512: digest,
    }))
  }
  feed(`${channel}.yml`)
  feed('latest.yml')
  if (rcTag) feed('rc.yml', { assetTag: rcTag, path: `../${tag}/${filename}` })
  const request = async (target, options) => {
    const { href } = target
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'manual')
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    requested.push(href)
    if (href === installer) return new Response(null, { status: 302, headers: { location: state.redirect } })
    if (href === cdn) return new Response(stream(state.payload))
    if (contents.has(href)) return new Response(contents.get(href))
    return new Response(null, { status: 404 })
  }
  return { url, filename, installer, cdn, contents, feed, requested, state,
    verify: () => verifyNextReleaseAssets(release, request) }
}

test('verifies alpha, latest and the RC bridge with one streamed installer', async () => {
  const sample = fixture()
  const result = await sample.verify()
  assert.deepEqual(result, {
    status: 'verified', repository, sourceSha, tag: alphaTag, channel: 'alpha', rcTag: bridgeTag,
    installer: { url: sample.installer, bytes: bytes.length, sha256, sha512 },
    sha256Url: sample.url('SHA256SUMS'),
    feeds: [sample.url('alpha.yml'), sample.url('latest.yml'), sample.url('rc.yml', bridgeTag)],
  })
  assert.deepEqual(sample.requested, [result.sha256Url, ...result.feeds, sample.installer, sample.cdn])
})

for (const [tag, channel] of [['v0.2.3-rc.1.20261130.36', 'rc'], ['v0.2.3', 'latest']]) {
  test(`verifies the ${channel} channel without a compatibility release`, async () => {
    const sample = fixture({ tag, rcTag: '', channel })
    const result = await sample.verify()
    assert.equal(result.channel, channel)
    assert.equal(result.rcTag, undefined)
    assert.deepEqual(result.feeds, [...new Set([sample.url(`${channel}.yml`), sample.url('latest.yml')])])
  })
}

for (const [label, change, error] of [
  ['wrong SHA256SUMS digest', sample => {
    sample.contents.set(sample.url('SHA256SUMS'), `${'0'.repeat(64)} *${sample.filename}`)
  }, /SHA256 disagrees/u],
  ['duplicate SHA256SUMS entry', sample => {
    sample.contents.set(sample.url('SHA256SUMS'), `${sha256} *${sample.filename}\n${sha256}  ${sample.filename}`)
  }, /one checksum/u],
  ['wrong installer SHA512', sample => {
    const digest = Buffer.alloc(64).toString('base64')
    sample.feed('alpha.yml', { digest })
    sample.feed('latest.yml', { digest })
    sample.feed('rc.yml', { assetTag: bridgeTag, path: `../${alphaTag}/${sample.filename}`, digest })
  }, /SHA512 disagrees/u],
  ['truncated installer', sample => {
    sample.state.payload = bytes.subarray(0, -1)
  }, /byte count 5 does not match 6/u],
  ['oversized installer', sample => {
    sample.state.payload = Buffer.concat([bytes, Buffer.of(1)])
  }, /byte count exceeds 6/u],
  ['missing published feed', sample => {
    sample.contents.delete(sample.url('latest.yml'))
  }, /HTTP 404.*latest\.yml/u],
  ['latest with the wrong size', sample => {
    sample.feed('latest.yml', { size: bytes.length + 1 })
  }, /latest\.yml disagrees/u],
  ['RC bridge pointing to its own installer', sample => {
    sample.feed('rc.yml', { assetTag: bridgeTag })
  }, /Installer URL.*rc\.yml/u],
  ['RC bridge with a stale legacy path', sample => {
    sample.feed('rc.yml', { assetTag: bridgeTag, path: `../${alphaTag}/${sample.filename}`, legacy: sample.filename })
  }, /Installer URL.*rc\.yml/u],
  ['non-GitHub installer redirect', sample => {
    sample.state.redirect = 'https://example.invalid/installer.exe'
  }, /Non-GitHub HTTPS redirect/u],
]) {
  test(`rejects ${label}`, async () => {
    const sample = fixture()
    change(sample)
    await assert.rejects(sample.verify(), error)
  })
}
