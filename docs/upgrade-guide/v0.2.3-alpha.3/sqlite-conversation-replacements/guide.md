---
kind: upgrade-guide
description: "SQLite Session databases upgrade to schema version 4, and JSONL conversation replacements require the upgraded reader."
---

# SQLite Session schema version 4

English | [中文](guide.zh.md)

## Change

In 0.2.3-alpha.3, the [SQLite Session provider](../../../../packages/session/session-persistence-sqlite/README.md#use-this-package) writes schema version 3. After upgrading, it writes version 4 so edited conversations can retain replacement records. The provider upgrades an existing database on first open in one transaction. If a step fails, it rolls back the schema changes and reports `SESSION_STORAGE_UPGRADE`. Builds that support up to schema version 3 refuse the upgraded file.

This change affects profiles that mount `@deepseek-ai/dsh-session-persistence-sqlite`.

The JSONL provider still writes Session format V4. The 0.2.3-alpha.3 reader rejects a sealed turn containing a conversation replacement record. If the final turn has no end record, that reader can treat the replacement and the records after it as a damaged tail. A subsequent append by the older build can truncate that tail.

## Migration

1. Before upgrading, stop every DSH process that uses the configured Session storage root and back up the entire root. Include every JSONL generation and, when using SQLite, the `.segments/` directory with the database, journal files, and cold Session archives.
2. For SQLite, start DSH with the same profile and open an existing Session. Wait for the provider to complete the upgrade, then check that the Session history opens.
3. For SQLite, run `PRAGMA user_version;` on `<root>/.segments/sessions.sqlite` to confirm it returns `4`.
4. For JSONL, open an edited Session with the upgraded build and confirm that the edited conversation appears.
5. To run 0.2.3-alpha.3 again, restore a compatible backup to a separate directory and set the older profile's Session persistence `root` to that copy. For JSONL, use a backup from before replacements were saved and keep its `compression` setting. If you have no compatible backup, give the older build an empty root. Use the upgraded build to open Sessions in the upgraded root.
