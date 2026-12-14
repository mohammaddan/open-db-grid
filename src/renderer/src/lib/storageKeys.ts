// Importing this module moves storage saved under the old "dbforge" keys to the
// new ones. Every module that reads these keys imports it from here, so the move
// always happens before the first read.

import { migrateLegacyStorage } from '@shared/storageKeys'

export { STORAGE_KEYS, PANEL_IDS } from '@shared/storageKeys'

migrateLegacyStorage(localStorage)
