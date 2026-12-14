// Auto-update state shared by main (UpdateService) and the renderer.

/** how this copy of the app was installed, which decides what an update can do */
export type InstallKind =
  /** AppImage: downloads in the background and installs on "Restart to update" */
  | 'appimage'
  /** .deb or other package: the package manager owns the files, so we only notify */
  | 'package'
  /** running from source / unpackaged: no update checks */
  | 'dev'

export type UpdateStatus =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateState {
  status: UpdateStatus
  kind: InstallKind
  currentVersion: string
  /** version offered by the latest release */
  latestVersion?: string
  /** 0–100 while downloading */
  percent?: number
  error?: string
  /** epoch ms of the last finished check (success or failure) */
  lastCheckedAt?: number
  releaseUrl: string
}

export const RELEASES_URL = 'https://github.com/mohammaddan/open-db-grid/releases'

export function releaseUrlFor(version?: string): string {
  return version ? `${RELEASES_URL}/tag/v${version}` : `${RELEASES_URL}/latest`
}

/** only our own release pages may be opened from the update UI */
export function isReleaseUrl(url: string): boolean {
  return url === RELEASES_URL || url.startsWith(RELEASES_URL + '/')
}
