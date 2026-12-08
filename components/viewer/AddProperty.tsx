'use client'

// "+ Adicionar propriedade" no fim do bloco (só para quem edita, com `manageProperties`, numa nota
// de base suportada): nome e tipo, depois a prévia e a confirmação, e a criação vale para todas as
// notas da base. Relação aparece na lista mas não se escolhe: ela se configura no vault.

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { CreatableFormat } from '@/lib/property-ops'
import { previewOp, startOp } from '@/lib/property-ops-client'
import {
  CREATABLE_FORMATS, OpConfirm, operationBlock, useOpFlow, type BaseOps,
} from '@/components/viewer/PropertyOperation'

export function AddProperty({ ops }: { ops: BaseOps }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [format, setFormat] = useState<CreatableFormat>('text')
  const btnRef = useRef<HTMLButtonElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const whyId = useId()

  // A operação começou: a confirmação já saiu (`useOpFlow`), o formulário fecha e o foco volta ao botão.
  const { flow, ask, confirm, cancel } = useOpFlow(ops, () => {
    setName('')
    setOpen(false)
    btnRef.current?.focus()
  })
  const close = () => {
    setOpen(false)
    cancel()
    btnRef.current?.focus()
  }

  const blocked = operationBlock(ops.status)
  const reason = blocked ? t(blocked) : null

  // Ao abrir, e ao voltar da confirmação, o foco vai para o nome; na confirmação, para o Cancelar.
  const showing = !open ? 'closed' : flow ? 'confirm:' + flow.phase : 'form'
  useEffect(() => {
    if (showing === 'form') nameRef.current?.focus()
    else if (showing.startsWith('confirm:')) {
      boxRef.current?.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')?.focus()
    }
  }, [showing])

  function submit(e: FormEvent) {
    e.preventDefault()
    const key = name.trim()
    if (key === '' || reason) return
    const op = { kind: 'create' as const, key, format }
    void ask({
      title: t('propertyOps.confirm.create', { key, type: t('properties.type.' + format) }),
      preview: busy => previewOp(ops.slug, ops.base, op, busy),
      start: (lost, busy) => startOp(ops.slug, ops.base, op, lost, busy),
    })
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Escape' || !open) return
    e.preventDefault()
    e.stopPropagation()
    close()
  }

  return (
    <div ref={boxRef} className={'vault-prop-add' + (open ? ' is-open' : '')} onKeyDown={onKey}>
      <button
        ref={btnRef}
        type="button"
        className="vault-prop-add-btn"
        aria-expanded={open}
        aria-disabled={reason ? 'true' : undefined}
        title={reason ?? undefined}
        onClick={() => {
          if (reason) return
          if (open) close()
          else setOpen(true)
        }}
      >
        {t('propertyOps.add.button')}
      </button>
      {open && flow ? (
        <OpConfirm flow={flow} onConfirm={() => void confirm()} onCancel={cancel} />
      ) : open ? (
        <form className="vault-prop-add-form" onSubmit={submit}>
          <input
            ref={nameRef}
            className="vault-prop-input"
            aria-label={t('propertyOps.menu.name')}
            value={name}
            onChange={e => setName(e.target.value)}
          />
          <select
            className="vault-prop-input"
            aria-label={t('propertyOps.menu.type')}
            value={format}
            onChange={e => setFormat(e.target.value as CreatableFormat)}
          >
            {CREATABLE_FORMATS.map(f => (
              <option key={f} value={f}>{t('properties.type.' + f)}</option>
            ))}
            <option value="relation" disabled>{t('properties.type.relation')}</option>
          </select>
          {/* Uma operação que começou com o formulário aberto: sem isto, Adicionar não faria nada. */}
          {reason ? <p id={whyId} className="vault-prop-error" role="alert">{reason}</p> : null}
          <span className="vault-prop-op-actions">
            <button
              type="submit" className="vault-prop-btn is-primary" disabled={name.trim() === ''}
              aria-disabled={reason ? 'true' : undefined} aria-describedby={reason ? whyId : undefined}
            >
              {t('propertyOps.add.submit')}
            </button>
            <button type="button" className="vault-prop-btn" onClick={close}>
              {t('propertyOps.confirm.cancel')}
            </button>
          </span>
        </form>
      ) : null}
    </div>
  )
}
