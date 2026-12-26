---
description: "Records the V4 persistence transitions from the upstream and community histories into the integrated schemas."
kind: persistence-change
---

# 2026-11-30-upstream-community-history-merge

English | [中文](2026-11-30-upstream-community-history-merge.zh.md)

## Summary

The merged V4 history retains inbox recalls and replacement admissions, the conversation replacement envelope, and attribution from either source history. The [retained record manifest](retained/manifest.json) identifies the upstream Timeline notice record used by the SDK time-zone acknowledgement.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The integrated V4 reader accepts existing records from either history. An inbox splice without optional recall or admission metadata retains the recorded queue mutation. An admitted user replacement keeps its raw audit range and derives the replacement through the recorded operation. System messages without section attribution retain their recorded text and replacement behavior. An official V4 reader without the conversation replacement envelope rejects the unsupported operation before applying the edit.

The community V4 reader can read the recorded message text without interpreting newer source attribution. The integrated reader preserves the attribution discriminator and JSON data, including IM, CUA, and reminder contexts. System section metadata retains the ordinary single-message operation and the full model-visible text. The earlier acknowledgements describe replacement admission and optional system section attribution. [Same-session message edit](2026-11-08-same-session-message-edit.md) and [System section admissions](2026-10-21-system-section-admissions.md).

<a id="verification"></a>
## Verification

The [canonical envelope tests](../../packages/core/session-store/tests/canonical-envelopes.spec.ts), [inbox tests](../../packages/core/agent-loop/tests/inbox.spec.ts), and [JSONL system admission tests](../../packages/session/session-persistence-jsonl/tests/system-rebuild-admission.spec.ts) passed 269 tests on Windows. The [persistence history tests](../../scripts/persistence-changes.spec.ts) exercise retained references, explicit merges, and rejection of incorrect parent digests.

<a id="dev-note"></a>
## Dev Note

None.
