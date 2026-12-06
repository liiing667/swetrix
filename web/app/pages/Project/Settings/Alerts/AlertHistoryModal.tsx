import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
} from '@headlessui/react'
import {
  BellRingingIcon,
  CheckCircleIcon,
  ClockIcon,
  XIcon,
} from '@phosphor-icons/react'
import dayjs from 'dayjs'
import { useEffect, useState } from 'react'
import { useFetcher } from 'react-router'

import type { ProjectViewActionData } from '~/routes/projects.$id'
import { Badge } from '~/ui/Badge'
import Button from '~/ui/Button'
import Loader from '~/ui/Loader'
import { Text } from '~/ui/Text'
import type {
  AlertHistory,
  AlertIncident,
  AlertEventType,
  AlertNotificationRecord,
} from '~/lib/models/AlertHistory'
import type { Alerts } from '~/lib/models/Alerts'

interface AlertHistoryModalProps {
  projectId: string
  alert: Pick<Alerts, 'id' | 'name'>
  canManage?: boolean
  onClose: () => void
}

const STATUS_LABEL: Record<AlertIncident['status'], string> = {
  triggered: '触发中',
  acknowledged: '已人工确认',
  recovered: '已恢复',
}

const STATUS_COLOUR = {
  triggered: 'red',
  acknowledged: 'yellow',
  recovered: 'green',
} as const

const EVENT_LABEL: Record<AlertEventType, string> = {
  trigger: '首次触发',
  repeat: '同窗口重复扫描',
  recovery: '恢复',
  acknowledge: '人工确认',
  rule_revision: '规则版本修订',
}

const NOTIFICATION_KIND_LABEL = {
  trigger: '触发通知',
  recovery: '恢复通知',
} as const

const formatTime = (value: number | string | null | undefined) => {
  if (value === null || value === undefined || value === '') return '—'
  const date = typeof value === 'number' ? dayjs(value) : dayjs(value)
  return date.isValid() ? date.format('YYYY-MM-DD HH:mm:ss') : String(value)
}

const notificationStatusColour = (
  status: AlertNotificationRecord['status'],
) => {
  if (status === 'sent') return 'green' as const
  if (status === 'failed') return 'red' as const
  if (status === 'skipped') return 'slate' as const
  return 'yellow' as const
}

const AlertHistoryModal = ({
  projectId,
  alert,
  canManage = false,
  onClose,
}: AlertHistoryModalProps) => {
  const fetcher = useFetcher<ProjectViewActionData>()
  const [history, setHistory] = useState<AlertHistory | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [acknowledgingId, setAcknowledgingId] = useState<string | null>(null)

  const loadHistory = () => {
    fetcher.submit(
      {
        intent: 'get-alert-history',
        alertId: alert.id,
        take: '50',
      },
      { method: 'POST', action: `/projects/${projectId}` },
    )
  }

  useEffect(() => {
    loadHistory()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alert.id])

  useEffect(() => {
    if (!fetcher.data) return

    const { intent, success, data, error: fetcherError } = fetcher.data

    if (intent === 'get-alert-history') {
      setLoading(false)
      if (success && data) {
        setHistory(data as AlertHistory)
        setError(null)
      } else {
        setError(
          typeof fetcherError === 'string' ? fetcherError : '无法加载告警历史',
        )
      }
    }

    if (intent === 'acknowledge-alert-incident') {
      setAcknowledgingId(null)
      if (success) {
        loadHistory()
      } else {
        setError(
          typeof fetcherError === 'string' ? fetcherError : '人工确认失败',
        )
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data])

  const acknowledge = (incidentId: string) => {
    setAcknowledgingId(incidentId)
    fetcher.submit(
      {
        intent: 'acknowledge-alert-incident',
        alertId: alert.id,
        incidentId,
      },
      { method: 'POST', action: `/projects/${projectId}` },
    )
  }

  return (
    <Dialog
      open
      onClose={onClose}
      className='relative z-50'
      aria-label={`${alert.name} alert history`}
    >
      <DialogBackdrop className='fixed inset-0 bg-gray-900/40 backdrop-blur-[2px] dark:bg-black/60' />
      <div className='fixed inset-0 z-10 overflow-y-auto'>
        <div className='flex min-h-full items-start justify-center p-4 sm:p-8'>
          <DialogPanel className='w-full max-w-4xl rounded-xl bg-white shadow-2xl ring-1 ring-gray-200 dark:bg-slate-950 dark:ring-slate-700/60'>
            <div className='flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-4 dark:border-slate-800'>
              <div className='min-w-0'>
                <DialogTitle
                  as='h3'
                  className='flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-gray-50'
                >
                  <ClockIcon
                    className='size-5 shrink-0 text-indigo-500'
                    aria-hidden
                  />
                  <span className='truncate'>告警历史与通知收件记录</span>
                </DialogTitle>
                <Text
                  as='p'
                  size='sm'
                  colour='secondary'
                  className='mt-1 truncate'
                >
                  {alert.name} · {alert.id}
                </Text>
              </div>
              <button
                type='button'
                onClick={onClose}
                aria-label='关闭'
                className='rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              >
                <XIcon className='size-5' />
              </button>
            </div>

            <div className='max-h-[75vh] overflow-y-auto px-5 py-4'>
              {loading && !history ? (
                <div className='flex items-center justify-center py-16'>
                  <Loader />
                </div>
              ) : error ? (
                <div className='rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'>
                  {error}
                </div>
              ) : !history || history.incidents.length === 0 ? (
                <div className='py-14 text-center'>
                  <BellRingingIcon className='mx-auto size-10 text-gray-300 dark:text-slate-700' />
                  <Text as='p' size='sm' colour='secondary' className='mt-3'>
                    暂无告警窗口事故记录。
                  </Text>
                </div>
              ) : (
                <div className='space-y-4'>
                  {history.incidents.map((incident) => (
                    <section
                      key={incident.id}
                      className='rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-slate-800 dark:bg-slate-900/30'
                    >
                      <div className='flex flex-wrap items-center gap-2'>
                        <Badge
                          colour={STATUS_COLOUR[incident.status]}
                          label={STATUS_LABEL[incident.status]}
                        />
                        <Badge
                          colour='indigo'
                          size='sm'
                          label={`规则 v${incident.ruleVersion}`}
                        />
                        <Badge
                          colour='slate'
                          size='sm'
                          label={`命中 ${incident.triggerCount} 次`}
                        />
                        <span className='ml-auto font-mono text-[11px] text-gray-500 dark:text-slate-400'>
                          {incident.windowKey}
                        </span>
                      </div>

                      <dl className='mt-3 grid grid-cols-1 gap-2 text-xs text-gray-600 sm:grid-cols-2 dark:text-slate-300'>
                        <div>
                          首次触发：{formatTime(incident.firstTriggeredAt)}
                        </div>
                        <div>
                          最近观测：{formatTime(incident.lastObservedAt)}
                        </div>
                        <div>
                          人工确认：{formatTime(incident.acknowledgedAt)}
                          {incident.acknowledgedBy
                            ? ` · ${incident.acknowledgedBy}`
                            : ''}
                        </div>
                        <div>恢复时间：{formatTime(incident.recoveredAt)}</div>
                      </dl>

                      {canManage && incident.status === 'triggered' ? (
                        <div className='mt-3'>
                          <Button
                            size='xs'
                            variant='secondary'
                            loading={
                              acknowledgingId === incident.id &&
                              fetcher.state !== 'idle'
                            }
                            onClick={() => acknowledge(incident.id)}
                          >
                            <CheckCircleIcon className='mr-1 size-4' />
                            人工确认（不关闭告警）
                          </Button>
                        </div>
                      ) : null}

                      <div className='mt-4'>
                        <Text
                          as='h4'
                          size='sm'
                          weight='semibold'
                          className='mb-2'
                        >
                          事件顺序
                        </Text>
                        <ol className='space-y-1.5 border-l border-gray-200 pl-4 dark:border-slate-700'>
                          {(incident.events ?? [])
                            .slice()
                            .sort((a, b) => a.sequence - b.sequence)
                            .map((event) => (
                              <li
                                key={event.id}
                                className='relative text-xs text-gray-600 dark:text-slate-300'
                              >
                                <span className='absolute top-1.5 -left-[21px] size-2 rounded-full bg-indigo-500' />
                                <span className='font-medium'>
                                  {EVENT_LABEL[event.type] ?? event.type}
                                </span>
                                <span className='ml-2 text-gray-400'>
                                  {formatTime(event.occurredAt)}
                                </span>
                                <span className='ml-2 font-mono text-[10px] text-gray-400'>
                                  seq {event.sequence}
                                </span>
                              </li>
                            ))}
                        </ol>
                      </div>

                      <div className='mt-4'>
                        <Text
                          as='h4'
                          size='sm'
                          weight='semibold'
                          className='mb-2'
                        >
                          通知收件记录
                        </Text>
                        <div className='space-y-2'>
                          {(incident.notifications ?? []).length === 0 ? (
                            <p className='text-xs text-gray-500 dark:text-slate-400'>
                              该事故暂无渠道收件记录。
                            </p>
                          ) : (
                            (incident.notifications ?? []).map(
                              (notification) => (
                                <div
                                  key={notification.id}
                                  className='rounded-md border border-gray-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-950/60'
                                >
                                  <div className='flex flex-wrap items-center gap-2'>
                                    <Badge
                                      colour={
                                        notification.kind === 'trigger'
                                          ? 'red'
                                          : 'green'
                                      }
                                      size='sm'
                                      label={
                                        NOTIFICATION_KIND_LABEL[
                                          notification.kind
                                        ]
                                      }
                                    />
                                    <Badge
                                      colour={notificationStatusColour(
                                        notification.status,
                                      )}
                                      size='sm'
                                      label={notification.status}
                                    />
                                    <span className='text-xs font-medium text-gray-700 dark:text-slate-200'>
                                      {notification.channelName} ·{' '}
                                      {notification.channelType}
                                    </span>
                                    {notification.closedAt ? (
                                      <span className='ml-auto text-[11px] text-emerald-600 dark:text-emerald-400'>
                                        通知已收敛关闭{' '}
                                        {formatTime(notification.closedAt)}
                                      </span>
                                    ) : null}
                                  </div>
                                  {notification.subject ? (
                                    <p className='mt-1 truncate text-xs text-gray-600 dark:text-slate-300'>
                                      {notification.subject}
                                    </p>
                                  ) : null}
                                  {notification.recipient ? (
                                    <p className='mt-0.5 truncate font-mono text-[10px] text-gray-400'>
                                      {notification.recipient}
                                    </p>
                                  ) : null}
                                  {notification.error ? (
                                    <p className='mt-1 text-xs text-red-600 dark:text-red-400'>
                                      {notification.error}
                                    </p>
                                  ) : null}
                                </div>
                              ),
                            )
                          )}
                        </div>
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>

            <div className='flex justify-end border-t border-gray-200 px-5 py-3 dark:border-slate-800'>
              <Button variant='secondary' size='sm' onClick={onClose}>
                关闭
              </Button>
            </div>
          </DialogPanel>
        </div>
      </div>
    </Dialog>
  )
}

export default AlertHistoryModal
