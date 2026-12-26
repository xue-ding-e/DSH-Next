---
description: "Join the community message edits and inbox history with the V4 screenshot, stream and message source records."
kind: persistence-change
---

# 2026-12-26-community-event-history-merge

English | [中文](2026-12-26-community-event-history-merge.zh.md)

## Summary

Six event types have two recorded predecessors. Each pair joins at the [integrated snapshot](2026-12-26-community-event-history-merge.schema.json) with the same V4 Session header.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The [community edit records](2026-11-08-same-session-message-edit.md) and [inbox history](2026-11-30-upstream-community-history-merge.md) preserve queue recalls, admissions and user-message replacements. The reader checks the replacement range and the matching surface operation before applying an edit. Records from the other branch can omit all of these fields. An earlier reader without edit support cannot replay a replacement as an ordinary append.

The [screenshot coordinate space](2026-12-16-browser-screenshot-css-viewport.md), stream request and trace identifiers, and token limits are optional. Earlier records retain their original image bytes and message text. The reader preserves source data for [reminders](2026-11-25-latest-reminder-source.md) and [automatic resume](2026-11-24-session-auto-resume-source.md) independently of the displayed message.

<a id="verification"></a>
## Verification

Run `pnpm run verify-persistence-changes` to check each predecessor digest against the stored schema. The [conversation append tests](../../packages/core/session-store/tests/conversation-append.spec.ts) cover edit metadata across single and batch appends. The [inbox tests](../../packages/core/agent-loop/tests/inbox.spec.ts) cover queued input.

<a id="dev-note"></a>
## Dev Note

None.
