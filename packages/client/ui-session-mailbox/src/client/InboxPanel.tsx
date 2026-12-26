/** Untrusted messages remain text nodes; read acknowledgement does not execute them. */
import { useCallback } from 'react'
import { english, type MailboxTranslate } from './locales.ts'
import type { MailboxMessage } from '@deepseek-ai/dsh-api-session-mailbox-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './MailboxDialog.module.css'

const receiptKeys = { queued: 'receiptQueued', acknowledged: 'receiptAcknowledged', cancelled: 'receiptCancelled' } as const

/** Each mounted receipt binds its own durable message to the current acknowledgement operation. */
function ReceiptButton({ record, busy, acknowledge, t }: {
  record: MailboxMessage
  busy: boolean
  acknowledge: (record: MailboxMessage) => void
  t: MailboxTranslate
}) {
  const confirm = useCallback(() => { acknowledge(record) }, [acknowledge, record])
  return <Button variant="outline" size="sm" disabled={busy} onClick={confirm}>{t('ack')}</Button>
}

/** Target-session inbox rendering independent of transport and Agent state. */
export function InboxPanel({ records, targets, busy, acknowledge, t = english }: {
  records: readonly MailboxMessage[]
  targets: readonly { id: SessionId; title: string }[]
  busy: boolean
  t?: MailboxTranslate
  acknowledge: (record: MailboxMessage) => void
}) {
  if (records.length === 0) return <p className={css.empty}>{t('emptyInbox')}</p>
  return <ul className={css.records} aria-label={t('inbox')}>
    {records.map(record => <li className={css.record} key={record.id}>
      <div className={css.recordHeader}>
        <span className={css.sender} title={record.source}>{targets.find(item => item.id === record.source)?.title ?? record.source}</span>
        <span className={css.receiptState}>{t(receiptKeys[record.status])}</span>
      </div>
      <pre className={css.recordText}>{record.text}</pre>
      {record.status === 'queued' && <div className={css.receiptActions}>
        <ReceiptButton record={record} busy={busy} acknowledge={acknowledge} t={t} />
      </div>}
    </li>)}
  </ul>
}
