---
kind: upgrade-guide
description: Session 对话辅助函数和 Workspace 目录规范化函数移出插件入口。
---

# Session 与 Workspace 辅助函数导入

[English](guide.md) | 中文

## 变更

DSH Next RC 从 `@deepseek-ai/dsh-session` 导出 `isConversationReplacementEvent`、`isConversationSeqVisible` 和 `validateConversationEvent`，并从 `@deepseek-ai/dsh-workspace` 导出 `normalizeAdditionalRoots`。新的插件入口移除这四个实现导出。直接从插件入口导入这些函数的自定义代码需要更新。

## 迁移

1. 写入 Session 时调用 `Session.append()` 或 `Session.appendBatch()`。Session 在提交前校验对话替换记录。校验完整日志的工具可以使用 `validateSessionLog`。
2. 修改 Workspace 时，调用 `Workspace.setAdditionalRoots()` 并传入所选目录。Workspace 在保存前规范化并校验目录。
3. 验证单个辅助函数的源码测试可以从 `@deepseek-ai/dsh-session/src/conversation.ts` 和 `@deepseek-ai/dsh-workspace/src/additional-roots.ts` 导入。用升级后的 profile 加载自定义插件，验证它执行的 Session 编辑或 Workspace 目录修改。
