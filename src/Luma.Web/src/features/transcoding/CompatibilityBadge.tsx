import { useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { t } from '../../lib/i18n'
import { Modal } from '../../components/ui/Modal'
import { IconButton, QuietButton } from '../../components/ui/Controls'
import type { Media } from '../browse/api'
import { compatibilityIssue } from './compatibility'

export function CompatibilityBadge({
  item,
  onOpen,
  className = '',
}: {
  item: Media
  onOpen: () => void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const issue = compatibilityIssue(item)
  const failedPreview =
    item.mediaType === 'video' && (item.thumbnail?.status === 'failed' || item.preview?.status === 'failed')
  if (!issue && !failedPreview) return null
  const description = issue
    ? t(`browse:compatibility.${issue.kind}`, { format: issue.format })
    : t('browse:compatibility.previewFailed')
  return (
    <>
      <IconButton
        label={description}
        onClick={() => setOpen(true)}
        className={`border-transparent bg-transparent hover:bg-transparent ${className}`}
      >
        <span className="inline-flex size-6 items-center justify-center rounded-full bg-canvas/95">
          <TriangleAlert aria-hidden="true" className="size-4 text-warning" />
        </span>
      </IconButton>
      {open && (
        <Modal open onOpenChange={setOpen} title={t('browse:compatibility.title')} description={description}>
          <div className="space-y-3 p-5">
            <p className="text-sm">{description}</p>
            <p className="text-sm text-muted">{t('browse:compatibility.description')}</p>
            <QuietButton
              variant="accent"
              onClick={() => {
                setOpen(false)
                onOpen()
              }}
            >
              {t('browse:compatibility.openVideo')}
            </QuietButton>
          </div>
        </Modal>
      )}
    </>
  )
}
