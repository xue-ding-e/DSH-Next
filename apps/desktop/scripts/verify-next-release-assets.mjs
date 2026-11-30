/** Verify the bytes and update feeds available to anonymous DSH Next downloaders. */
import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider.js'
import { load } from 'js-yaml'
import { desktopBuildVersionChannel } from './desktop-build-version.mjs'

const MAX_METADATA_BYTES = 64 * 1024
const REDIRECTS = new Set([301, 302, 303, 307, 308])

async function openAsset(asset, request) {
  let url = new URL(asset)
  for (let redirects = 0; redirects <= 5; redirects++) {
    const githubHost = url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com')
    if (url.protocol !== 'https:' || !githubHost || url.username || url.password || url.port) {
      throw new Error(`Non-GitHub HTTPS redirect for ${asset}`)
    }
    const response = await request(url, { redirect: 'manual', credentials: 'omit' })
    if (response.status === 200 && response.body) return response.body
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location || !REDIRECTS.has(response.status)) throw new Error(`HTTP ${response.status} for ${asset}`)
    url = new URL(location, url)
  }
  throw new Error(`Too many redirects for ${asset}`)
}

async function readMetadata(asset, request) {
  const body = await openAsset(asset, request)
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > MAX_METADATA_BYTES) throw new Error(`Release metadata exceeds ${MAX_METADATA_BYTES} bytes at ${asset}`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

function readSha256(text, filename) {
  const matches = text.split(/\r?\n/u)
    .map(line => /^([0-9a-f]{64}) [ *](.+)$/iu.exec(line))
    .filter(match => match?.[2] === filename)
  if (matches.length !== 1) throw new Error(`SHA256SUMS must contain one checksum for ${filename}`)
  return matches[0][1].toLowerCase()
}

function readFeed(text, asset, tag, version, installer, provider) {
  const info = load(text, { filename: asset })
  if (info?.version !== version) throw new Error(`Incorrect version in ${asset}. Expected ${version}`)
  if (!Array.isArray(info.files) || info.files.length !== 1) throw new Error(`Expected one installer in ${asset}`)
  const [file] = info.files
  if (!file || typeof file.url !== 'string' || typeof info.path !== 'string'
    || !Number.isSafeInteger(file.size) || file.size <= 0
    || typeof file.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/u.test(file.sha512)
    || info.sha512 !== file.sha512) {
    throw new Error(`Invalid installer metadata in ${asset}`)
  }
  const [modern] = provider.resolveFiles({ ...info, tag })
  const [legacy] = provider.resolveFiles({ tag, path: info.path, sha512: info.sha512 })
  if (modern.url.href !== installer || legacy.url.href !== installer) {
    throw new Error(`Installer URL in ${asset} must resolve to ${installer}`)
  }
  return { url: asset, bytes: file.size, sha512: file.sha512 }
}

/**
 * Read the confirmed release's canonical public asset URLs. Channel feeds must select one installer, which is read once.
 * @param {{repository: string, sourceSha: string, tag: string, rcTag: string}} release - Tags confirmed by the publisher.
 * @param {typeof fetch} request - HTTPS fetch implementation.
 * @returns {Promise<object>} Verification evidence for the job log and summary.
 */
export async function verifyNextReleaseAssets({ repository, sourceSha, tag, rcTag }, request = fetch) {
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/iu.test(repository) || !/^[0-9a-f]{40}$/u.test(sourceSha)) {
    throw new Error('Expected a GitHub repository and the full checkout SHA')
  }
  if (!/^v[0-9][0-9a-z.-]+$/iu.test(tag)) throw new Error('Expected a published Next version tag')
  const version = tag.slice(1)
  const channel = desktopBuildVersionChannel(version)
  if (channel === 'alpha' ? !/^v[0-9][0-9a-z.-]+$/iu.test(rcTag) || rcTag === tag : rcTag !== '') {
    throw new Error('Unexpected RC compatibility tag for the published channel')
  }
  const filename = `dsh-next-${version}-win-x64-unsigned.exe`
  const assetUrl = (assetTag, file) => `https://github.com/${repository}/releases/download/${assetTag}/${file}`
  const installer = assetUrl(tag, filename)
  const sha256Url = assetUrl(tag, 'SHA256SUMS')
  const [owner, repo] = repository.split('/')
  const provider = new GitHubProvider({ provider: 'github', owner, repo }, undefined, { platform: 'win32' })
  const feedNames = new Set([`${channel}.yml`, 'latest.yml'])
  const feedAssets = [...feedNames].map(name => ({ url: assetUrl(tag, name), tag }))
  if (rcTag) feedAssets.push({ url: assetUrl(rcTag, 'rc.yml'), tag: rcTag })
  const [expectedSha256, ...feeds] = await Promise.all([
    readMetadata(sha256Url, request).then(text => readSha256(text, filename)),
    ...feedAssets.map(async asset => readFeed(await readMetadata(asset.url, request), asset.url, asset.tag, version, installer, provider)),
  ])
  const [expected] = feeds
  for (const feed of feeds.slice(1)) {
    if (feed.bytes !== expected.bytes || feed.sha512 !== expected.sha512) {
      throw new Error(`Installer size or SHA512 in ${feed.url} disagrees with ${expected.url}`)
    }
  }
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  let bytes = 0
  for await (const chunk of await openAsset(installer, request)) {
    bytes += chunk.byteLength
    if (bytes > expected.bytes) throw new Error(`Installer byte count exceeds ${expected.bytes} for ${installer}`)
    sha256.update(chunk)
    sha512.update(chunk)
  }
  const computedSha256 = sha256.digest('hex')
  const computedSha512 = sha512.digest('base64')
  if (bytes !== expected.bytes) throw new Error(`Installer byte count ${bytes} does not match ${expected.bytes} for ${installer}`)
  if (computedSha256 !== expectedSha256) throw new Error(`Installer SHA256 disagrees with ${sha256Url}`)
  if (computedSha512 !== expected.sha512) throw new Error(`Installer SHA512 disagrees with ${expected.url}`)
  return {
    status: 'verified', repository, sourceSha, tag, channel, ...(rcTag ? { rcTag } : {}),
    installer: { url: installer, bytes, sha256: computedSha256, sha512: computedSha512 },
    sha256Url, feeds: feedAssets.map(asset => asset.url),
  }
}

if (import.meta.main) {
  const release = {
    repository: process.env.GITHUB_REPOSITORY ?? '',
    sourceSha: process.env.NEXT_SOURCE_SHA ?? '',
    tag: process.env.NEXT_PUBLISHED_TAG ?? '',
    rcTag: process.env.NEXT_PUBLISHED_RC_TAG ?? '',
  }
  let result
  try {
    result = await verifyNextReleaseAssets(release)
  } catch (error) {
    result = { status: 'failed', ...release, error: error.message }
    process.exitCode = 1
  }
  const json = JSON.stringify(result)
  console.log(json)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Public DSH Next release assets\n\n\`\`\`json\n${json}\n\`\`\`\n`)
}
