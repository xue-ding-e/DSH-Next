---
description: "将社区消息编辑和收件箱历史与 V4 截图、流式响应和消息来源记录合并。"
kind: persistence-change
---

# 2026-12-26-community-event-history-merge

[English](2026-12-26-community-event-history-merge.md) | 中文

## 概述

六个事件类型各有两份已记录的前驱。两条历史都接入[合并后的快照](2026-12-26-community-event-history-merge.schema.json)，沿用 V4 会话头。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 2
id: 2026-12-26-community-event-history-merge
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous:
      - id: "2026-11-30-upstream-community-history-merge"
        before: "9152fa6e67350362ba38cd1e4c8f1d8c2f267b2eb13faead66a15fe49df6ef22"
      - id: "2026-12-16-browser-screenshot-css-viewport"
        before: "064abf4a542493ad90cdd42f52ed034337eea53d31e0fc9e5f07199f5151b409"
    after: "cea4fbcf768f49fb9b468841b7f1b62a26f3ce40f8738bf7174c3396a3f3d03b"
    decision: same-version
  - root: "event:assistant/message"
    previous:
      - id: "2026-11-08-same-session-message-edit"
        before: "6a9b7750e3320c9747f887bc4d0d72c18b53533892dd6a3d91b7b3b0dc39e0ca"
      - id: "2026-12-16-browser-screenshot-css-viewport"
        before: "a45a01321b7adfd7ee48b35a7de5cd6a569b79e0470754f3e86560a0b3dcf3b8"
    after: "a0844b1023e04b72d88e5c644ccff4f4ca3bc8725c13c5ee17fc153f2199c0b3"
    decision: same-version
  - root: "event:developer/message"
    previous:
      - id: "2026-11-30-upstream-community-history-merge"
        before: "b1b4ce0a155a669d9ed4a2f496839b5a153bdf4964865fed3337b271c9de2e2a"
      - id: "2026-12-16-browser-screenshot-css-viewport"
        before: "2e8625ba2484145038031ef1e70c05298574d4ecd35b80b2974d5ea4888df597"
    after: "b7f1dbe01ac91df62918e24e0fff387cf214036b54cda58334b0faabef18f9a5"
    decision: same-version
  - root: "event:system/message"
    previous:
      - id: "2026-11-30-upstream-community-history-merge"
        before: "d55f55b360e3793ee8f555729fc5db9ac99f4860dd337d0a7759d310613083e4"
      - id: "2026-12-16-browser-screenshot-css-viewport"
        before: "59f8cd636e82054bd420ffc7c763a3e2211c57eed9cc2c5b45131fc4a15462fc"
    after: "417449ac381a6471eec3d8a5840ddbbabfbed2c61b068e75bbc15435a7acbe52"
    decision: same-version
  - root: "event:tool/result"
    previous:
      - id: "2026-11-08-same-session-message-edit"
        before: "6091de7d58c70517b5d69c03bebf2f7c520c6756b74d060b7f09a0863f2bc2b3"
      - id: "2026-12-16-browser-screenshot-css-viewport"
        before: "17192b50dbce4e099357665050a752401e2e8a24524215e39349bab8ac9b5d05"
    after: "ffc4add2504bcbef3fa0d18c69455433c771d678d271f093c1080d7a9d0faeb6"
    decision: same-version
  - root: "event:user/message"
    previous:
      - id: "2026-11-30-upstream-community-history-merge"
        before: "a5715e64e6d847e315fe38eb241db0cd01b996161e498307272860975dbb8990"
      - id: "2026-12-16-browser-screenshot-css-viewport"
        before: "41f33aa1ade0e3abfbe9faf9651c900ee02162a549b4d8e9cfaa07835cfd3cec"
    after: "ecef14532f50276bcbb36e34bcc04f808367595adfda0027bfd8427cfb532f8c"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

[社区编辑记录](2026-11-08-same-session-message-edit.zh.md)与[收件箱历史](2026-11-30-upstream-community-history-merge.zh.md)保留队列撤回、消息准入和用户消息替换。读取器应用编辑前会核对替换范围与对应的展示操作。另一条历史的记录可以省略这些字段。不支持编辑的旧读取器不能把替换操作当作普通追加来回放。

[截图坐标系](2026-12-16-browser-screenshot-css-viewport.zh.md)、流式请求和跟踪标识以及令牌上限均可省略。早期记录保留原始图片字节和消息正文。读取器独立于显示的消息保留[提醒](2026-11-25-latest-reminder-source.zh.md)和[自动恢复](2026-11-24-session-auto-resume-source.zh.md)的来源数据。

<a id="verification"></a>
## 验证

运行 `pnpm run verify-persistence-changes`，逐个核对前驱摘要和存储的结构。[会话追加测试](../../packages/core/session-store/tests/conversation-append.spec.ts)覆盖单条与批量追加时的编辑元数据，[收件箱测试](../../packages/core/agent-loop/tests/inbox.spec.ts)覆盖排队的输入。

<a id="dev-note"></a>
## 开发备注

无。
