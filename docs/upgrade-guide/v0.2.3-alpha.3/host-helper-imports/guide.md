---
kind: upgrade-guide
description: Session conversation helpers and Workspace root normalization leave their plugin entries.
---

# Session and Workspace helper imports

English | [中文](guide.zh.md)

## Change

The DSH Next RC exports `isConversationReplacementEvent`, `isConversationSeqVisible`, and `validateConversationEvent` from `@deepseek-ai/dsh-session`, and `normalizeAdditionalRoots` from `@deepseek-ai/dsh-workspace`. The new plugin entries drop those four implementation exports. This affects custom code that imports them from those entries.

## Migration

1. For Session writes, call `Session.append()` or `Session.appendBatch()`. The Session validates conversation replacements before committing them. Tools that validate complete logs can use `validateSessionLog`.
2. For Workspace changes, call `Workspace.setAdditionalRoots()` with the requested selection. The Workspace normalizes and validates the roots before saving.
3. Source tests that exercise the individual helpers can import `@deepseek-ai/dsh-session/src/conversation.ts` and `@deepseek-ai/dsh-workspace/src/additional-roots.ts`. Load the custom plugin with the upgraded profile and check the Session edit or Workspace root change it performs.
