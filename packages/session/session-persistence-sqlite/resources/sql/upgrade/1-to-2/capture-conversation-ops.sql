-- Hold conversation operations from older Next frames until the 3-to-4 step adds their column.
CREATE TEMP TABLE dsh_upgrade_conversation_ops (
  event_no INTEGER PRIMARY KEY,
  conversation_op TEXT NOT NULL
) STRICT;
