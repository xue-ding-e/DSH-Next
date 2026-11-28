---
kind: upgrade-guide
description: "SQLite Session 数据库升级到 schema 版本 4，JSONL 对话替换记录需要用升级后的构建读取。"
---

# SQLite Session schema 版本 4

[English](guide.md) | 中文

## 变更

在 0.2.3-alpha.3 中，[SQLite Session 提供方](../../../../packages/session/session-persistence-sqlite/README.zh.md#use-this-package)写入 schema 版本 3。升级后写入版本 4，以便为编辑过的对话保留替换记录。提供方在首次打开现有数据库时用一个事务完成升级。任一步失败时，提供方回滚 schema 变更并报告 `SESSION_STORAGE_UPGRADE`。最高支持 schema 版本 3 的构建会拒绝打开升级后的文件。

此变更影响挂载 `@deepseek-ai/dsh-session-persistence-sqlite` 的配置档案。

JSONL 提供方仍写入 Session 格式 V4。0.2.3-alpha.3 的读取器会拒绝包含对话替换记录且已封口的回合。如果最后一轮尚未写入结束记录，该读取器可能把替换记录及之后的内容当成损坏尾段。较早的构建再次向该日志追加时可能截断这段内容。

## 迁移

1. 升级前，停止使用所配置 Session 存储根目录的所有 DSH 进程，然后备份整个根目录。备份应包含所有 JSONL 代际文件。使用 SQLite 时，也要包含保存数据库、日志文件和 Session 冷归档的 `.segments/` 目录。
2. 使用 SQLite 时，用同一配置档案启动 DSH 并打开现有 Session。等待提供方完成升级，再确认会话历史可以打开。
3. 使用 SQLite 时，在 `<root>/.segments/sessions.sqlite` 上运行 `PRAGMA user_version;`，确认返回 `4`。
4. 使用 JSONL 时，用升级后的构建打开编辑过的 Session，确认显示的是编辑后的对话。
5. 要再次运行 0.2.3-alpha.3，请把兼容备份恢复到单独的目录，并将旧版配置档案中 Session 持久化的 `root` 指向该副本。使用 JSONL 时，请选择保存替换记录之前的备份，并沿用其 `compression` 设置。没有兼容备份时，请给旧构建配置一个空的根目录。升级后的根目录中的 Session 请用升级后的构建打开。
