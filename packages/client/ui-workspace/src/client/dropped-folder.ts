/**
 * Resolve an operating-system drag to the host directory it carries. A browser
 * hands a directory the same `File` an empty file would produce and exposes no
 * path, so the entry API supplies the "is a directory" fact and the desktop
 * preload's path bridge supplies the host path. Surfaces differ only in the
 * copy they show for the two failure kinds.
 */

/** Host path bridge the desktop preload exposes for dragged files. */
interface HostPathBridge {
  pathFor: (file: File) => string
}

function hostPathBridge(): HostPathBridge | undefined {
  const bridge = (globalThis as typeof globalThis & { __DSH_HOST_PATHS__?: HostPathBridge }).__DSH_HOST_PATHS__
  return bridge?.pathFor === undefined ? undefined : bridge
}

/** What a drop's first file entry resolved to. */
export type DroppedFolder =
  /** The drag carried an operating-system directory whose host path is readable. */
  | { readonly kind: 'folder'; readonly path: string }
  /** The drag carried no directory (a plain file, or a payload without file entries). */
  | { readonly kind: 'notFolder' }
  /** A directory was dragged, but this page serves no host path bridge (a browser, not the desktop app). */
  | { readonly kind: 'pathUnavailable' }

/**
 * Resolve a drop to one host directory path.
 * @param dataTransfer - the drop's transfer; only its first file entry is read.
 * @returns the first dropped directory, or which part of the resolution failed.
 */
export function droppedFolderPath(dataTransfer: DataTransfer): DroppedFolder {
  const item = [...dataTransfer.items].find(candidate => candidate.kind === 'file')
  if (item === undefined) return { kind: 'notFolder' }
  const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
  if (entry?.isDirectory !== true) return { kind: 'notFolder' }
  const file = dataTransfer.files.item(0)
  const path = file === null ? '' : hostPathBridge()?.pathFor(file) ?? ''
  return path === '' ? { kind: 'pathUnavailable' } : { kind: 'folder', path }
}
