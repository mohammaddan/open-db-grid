// Which Linux password store Electron's safeStorage should use.
//
// Chromium picks it from the desktop's name and, on one it doesn't know (niri,
// sway, Hyprland, i3, LXQt, …), gives up on encryption even when a keyring is
// running. Saved passwords would then be lost on every exit.

/** desktops Chromium maps to GNOME Keyring/libsecret or KWallet by itself */
const KNOWN_DESKTOPS = new Set([
  'cosmic', 'deepin', 'gnome', 'kde', 'pantheon', 'ukui', 'unity', 'x-cinnamon', 'xfce'
])

/** value for Chromium's --password-store, or undefined to leave its choice alone */
export function passwordStoreFor(platform: string, currentDesktop: string | undefined): string | undefined {
  if (platform !== 'linux') return undefined
  const names = (currentDesktop ?? '').toLowerCase().split(':')
  if (names.some((n) => KNOWN_DESKTOPS.has(n.trim()))) return undefined
  // without a Secret Service this falls back to "no encryption", as before
  return 'gnome-libsecret'
}
