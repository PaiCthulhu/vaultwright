'use client'

// "+ Adicionar propriedade" no fim do bloco (só para quem edita, com `manageProperties`, numa nota
// de base suportada): nome e tipo, depois a prévia e a confirmação, e a criação vale para todas as
// notas da base. Relação pede também o alvo, escolhido no próprio formulário.

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { CreatableFormat } from '@/lib/property-ops'
import type { RelationSetting } from '@/lib/relation-target'
import { MenuIcon } from '@/components/viewer/MenuIcon'
import { RelationTargetPicker, relationSummary, targetName } from '@/components/viewer/RelationTargetPicker'
import {
  CREATABLE_FORMATS, OpConfirm, failureText, opFlowSpec, operationBlock, useOpFlow, type BaseOps,
} from '@/components/viewer/PropertyOperation'

export function AddProperty({ ops }: { ops: BaseOps }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [format, setFormat] = useState<CreatableFormat>('text')
  // Só com o tipo Relação: o alvo e o limite escolhidos, e o seletor reaberto por cima deles.
  const [relation, setRelation] = useState<RelationSetting | null>(null)
  const [picking, setPicking] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const whyId = useId()

  // A operação começou: a confirmação já saiu (`useOpFlow`), o formulário fecha e o foco volta ao botão.
  const { flow, ask, confirm, cancel } = useOpFlow(ops, () => {
    setName('')
    setFormat(f => (f === 'relation' ? 'text' : f))
    setRelation(null)
    setPicking(false)
    setOpen(false)
    btnRef.current?.focus()
  })
  const close = () => {
    setOpen(false)
    setPicking(false)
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

  // O controle que toma o lugar do que tinha o foco, posto depois do render que o traz.
  const focusNext = useRef<string | null>(null)
  useEffect(() => {
    if (focusNext.current === null) return
    boxRef.current?.querySelector<HTMLElement>(focusNext.current)?.focus()
    focusNext.current = null
  })

  // Os alvos vêm da configuração da base, relida ao escolher Relação e ao reabrir com ela. Só a
  // última leitura conta. Devolve se deu certo.
  const loadSeq = useRef(0)
  async function loadTargets(): Promise<boolean> {
    const seq = ++loadSeq.current
    setLoading(true)
    setLoadError(null)
    const fail = await ops.loadConfig()
    if (seq !== loadSeq.current) return false
    setLoading(false)
    if (fail) setLoadError(failureText(t, fail))
    return fail === null
  }

  // O foco fica no tipo: pelo teclado, as setas passam por Relação a caminho de outro.
  function changeFormat(next: CreatableFormat) {
    setFormat(next)
    setPicking(false)
    if (next === 'relation') void loadTargets()
  }

  // Reabre o seletor. Depois de uma leitura que falhou, lê de novo antes; o botão fica no lugar
  // enquanto isso, e o foco só vai para a busca se não saiu dele.
  async function reopenPicker(button: HTMLElement) {
    if (loading) return
    if ((loadError !== null || !ops.config) && !(await loadTargets())) return
    if (document.activeElement === button || document.activeElement === document.body) focusNext.current = '.vault-prop-target input'
    setPicking(true)
  }

  function chooseTarget(setting: RelationSetting) {
    focusNext.current = '.vault-prop-target-chosen'
    setRelation(setting)
    setPicking(false)
  }

  // Voltar do seletor: ao alvo que já havia; sem nenhum, ao tipo, que deixa de ser Relação.
  function leavePicker() {
    focusNext.current = relation ? '.vault-prop-target-chosen' : 'select'
    setPicking(false)
    if (!relation) setFormat('text')
  }

  const missing = name.trim() === '' || (format === 'relation' && !relation)

  function submit(e: FormEvent) {
    e.preventDefault()
    const key = name.trim()
    if (missing || reason) return
    const setting = format === 'relation' && relation ? relation : undefined
    void ask(opFlowSpec(
      ops, { kind: 'create', key, format, ...(setting && { relation: setting }) },
      t('propertyOps.confirm.create', { key, type: t('properties.type.' + format) }),
      setting && relationSummary(t, setting),
    ))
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
          else {
            setOpen(true)
            if (format === 'relation') void loadTargets()
          }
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
            onChange={e => changeFormat(e.target.value as CreatableFormat)}
          >
            {CREATABLE_FORMATS.map(f => (
              <option key={f} value={f}>{t('properties.type.' + f)}</option>
            ))}
          </select>
          {format === 'relation' ? (
            <div className="vault-prop-add-target">
              {relation && !picking ? (
                <button
                  type="button" className="vault-prop-keymenu-item vault-prop-target-chosen" title={relation.target}
                  aria-disabled={loading ? 'true' : undefined} onClick={e => void reopenPicker(e.currentTarget)}
                >
                  <span className="vault-prop-keymenu-text">
                    <span className="vault-prop-keymenu-label">{t('propertyOps.relation.target')}</span>
                  </span>
                  <span className="vault-prop-keymenu-value">
                    {targetName(relation.target) + (relation.limit === 1 ? ' · ' + t('propertyOps.relation.onePage') : '')}
                  </span>
                  <MenuIcon name="chevron" />
                </button>
              ) : loading ? (
                <p className="vault-prop-keymenu-status" role="status">{t('propertyOps.menu.loading')}</p>
              ) : loadError || !ops.config ? null : (
                <RelationTargetPicker
                  targets={ops.config.relationTargets} value={relation} busyReason={reason}
                  onChoose={chooseTarget} onBack={leavePicker}
                />
              )}
              {loadError ? <p className="vault-prop-error" role="alert">{loadError}</p> : null}
            </div>
          ) : null}
          {/* Uma operação que começou com o formulário aberto: sem isto, Adicionar não faria nada. */}
          {reason ? <p id={whyId} className="vault-prop-error" role="alert">{reason}</p> : null}
          <span className="vault-prop-op-actions">
            <button
              type="submit" className="vault-prop-btn is-primary" disabled={missing}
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
