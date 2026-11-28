/** Schema version 3 to 4 adds durable conversation replacement metadata. @module */
import type { Migration } from './types.ts'

/** Adds a nullable column and restores metadata carried from an upgraded frame store. */
export const conversation: Migration = {
  from: 3,
  to: 4,
  apply(db, { sql }): void {
    db.exec(sql.text('upgrade/3-to-4/add-conversation-op'))
  },
}
