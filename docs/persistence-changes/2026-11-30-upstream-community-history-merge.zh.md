---
description: "记录官方和社区历史合流到集成 schema 的 V4 持久化转换。"
kind: persistence-change
---

# 2026-11-30-upstream-community-history-merge

[English](2026-11-30-upstream-community-history-merge.md) | 中文

## 概述

合流后的 V4 历史保留 inbox 撤回和替换准入、对话替换事件封装及双方历史的归属信息。[保留记录清单](retained/manifest.json)标识 SDK 时区确认记录引用的官方时间线通知记录。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 2
id: 2026-11-30-upstream-community-history-merge
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous:
      - id: "2026-11-05-timeline-priority-notice"
        before: "2d53d51342b974714017e795f55449cb15ccfb4078ed3139eed8d91949bf6c53"
      - id: "2026-11-24-todo-reminder-source"
        before: "a6ad7b1b4ecb39b6c2c6ba801bff9d2601e990acf846db7217350fab6d05fea8"
    after: "9152fa6e67350362ba38cd1e4c8f1d8c2f267b2eb13faead66a15fe49df6ef22"
    decision: same-version
  - root: "event:developer/message"
    previous:
      - id: "2026-11-05-timeline-priority-notice"
        before: "980d8d94d33535da78d462a086c11381444180860358de077a128a58287515f4"
      - id: "2026-11-24-todo-reminder-source"
        before: "1fa784dd2338cf16d2641a437ad6f2ae81ad3e2d8e9c8b5f1dd983e1682e2a6f"
    after: "b1b4ce0a155a669d9ed4a2f496839b5a153bdf4964865fed3337b271c9de2e2a"
    decision: same-version
  - root: "event:system/message"
    previous:
      - id: "2026-10-21-system-section-admissions"
        before: "ed3b0ee800e0ef9ab6ddd10cb18ac8ea2e866f624e599a5201ff7ddc74780c5d"
      - id: "2026-11-08-same-session-message-edit"
        before: "1f3f044e7b79fff644ca9bafae110e2247e7568dbde4bb974068d1fbd382f588"
    after: "d55f55b360e3793ee8f555729fc5db9ac99f4860dd337d0a7759d310613083e4"
    decision: same-version
  - root: "event:user/message"
    previous:
      - id: "2026-11-05-timeline-priority-notice"
        before: "92b7a8e68375cda40fb5209d5a174d13ddaa38446fa6eeaea792f4b0a755e80d"
      - id: "2026-11-24-todo-reminder-source"
        before: "c234c1ee836693b406782c6dac3abfe3644abc814216ef765ff1bd08682ac1cf"
    after: "a5715e64e6d847e315fe38eb241db0cd01b996161e498307272860975dbb8990"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

集成版 V4 读取器接受双方历史的已有记录。缺少可选撤回或准入元数据的 inbox splice 保留已记录的队列修改。已准入的用户消息替换保留原始审计区间，并按记录的操作派生替换结果。没有分节归属的系统消息保留已记录的文本和替换行为。缺少对话替换事件封装的官方 V4 读取器在应用编辑前拒绝不支持的操作。

社区 V4 读取器可以读取已记录的消息文本，无需解释较新的来源归属。集成版读取器保留归属判别字段和 JSON 数据，包括 IM、CUA 和提醒上下文。系统分节元数据保留普通的单条消息操作和完整的模型可见文本。早期确认记录说明替换准入和可选的系统分节归属。[同一会话消息编辑](2026-11-08-same-session-message-edit.zh.md)与[系统分节准入](2026-10-21-system-section-admissions.zh.md)。

<a id="verification"></a>
## 验证

[规范封装测试](../../packages/core/session-store/tests/canonical-envelopes.spec.ts)、[inbox 测试](../../packages/core/agent-loop/tests/inbox.spec.ts)和 [JSONL 系统准入测试](../../packages/session/session-persistence-jsonl/tests/system-rebuild-admission.spec.ts)在 Windows 通过 269 项测试。[持久化历史测试](../../scripts/persistence-changes.spec.ts)覆盖保留记录引用、显式合流及拒绝错误的前驱摘要。

<a id="dev-note"></a>
## 开发备注

无。
