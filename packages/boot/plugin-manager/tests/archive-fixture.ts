/** Pack archive fixtures with node-tar for headers and Node zlib for gzip. */
import { readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { create } from 'tar'

/**
 * Pack files into a test archive, using the standard npm layout by default.
 * @param file Destination archive.
 * @param cwd Directory containing the files to pack.
 * @param options Optional archive entry list, prefix, and compression.
 */
export function packTestArchive(
  file: string,
  cwd: string,
  { files = ['package.json'], prefix = 'package', gzip = true }: {
    files?: string[]
    prefix?: string
    gzip?: boolean
  } = {},
): void {
  create({ file, cwd, prefix, sync: true }, files)
  if (gzip) writeFileSync(file, gzipSync(readFileSync(file)))
}
