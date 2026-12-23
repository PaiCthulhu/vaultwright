'use client'

import { memo, useLayoutEffect, useMemo, useRef } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { PropertyIcon } from '@/components/viewer/PropertyIcon'
import { isEmpty, isHidden } from '@/components/viewer/PropertiesBlock'
import type { VersionView } from '@/lib/history-api'
import { fitCanvases } from '@/lib/canvas-fit'
import { inertHtml, scopedCss } from '@/lib/history-html'
import { nfc } from '@/lib/nfc'
import { parseHtmlSegments } from '@/lib/parse-html-segments'
import { truncatedTitle } from '@/lib/truncated-title'

type Row = VersionView['rendered']['properties'][number]

// O HTML que o servidor renderizou, sem nada que aja. Memoizado: um render da janela não reaplica o
// innerHTML, que fecharia os `<details>` abertos.
const InertHtml = memo(function InertHtml({ html, className, scope, inline }: {
  html: string
  className: string
  scope: string
  inline?: boolean
}) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const inner = useMemo(() => ({ __html: inertHtml(html, t, scope) }), [html, t, scope])
  useLayoutEffect(() => (ref.current ? fitCanvases(ref.current) : undefined), [inner])
  if (inline) return <span className={className} dangerouslySetInnerHTML={inner} />
  return <div ref={ref} className={className} dangerouslySetInnerHTML={inner} />
})

// As propriedades, sempre abertas (é o que se compara) e só de leitura. A escondida pela base que
// difere aparece com as outras: escondê-la esconderia a mudança.
function HistoryProperties({ rows, differs, scope }: { rows: Row[]; differs: ReadonlySet<string>; scope: string }) {
  const { t } = useI18n()
  const isDifferent = (p: Row) => differs.has(nfc(p.key))
  const hidden = rows.filter(p => isHidden(p) && !isDifferent(p))
  const renderRow = (p: Row) => (
    <div key={p.key} className={`vault-prop${isDifferent(p) ? ' is-different' : ''}`}>
      <span className="vault-prop-key">
        <PropertyIcon row={p} />
        <span className="vault-prop-keyname" onMouseEnter={e => truncatedTitle(e.currentTarget)}>{p.key}</span>
        {isDifferent(p) ? <span className="vault-prop-sr"> ({t('history.differs')})</span> : null}
      </span>
      {isEmpty(p)
        ? <span className="vault-prop-val vault-prop-empty">{t('properties.empty')}</span>
        : <InertHtml inline html={p.html} className="vault-prop-val" scope={scope} />}
    </div>
  )
  return (
    <div className="vault-properties">
      <div className="vault-properties-body">
        {rows.filter(p => !hidden.includes(p)).map(renderRow)}
        {hidden.length > 0 ? (
          <details className="vault-history-more">
            <summary>{t(hidden.length === 1 ? 'properties.moreOne' : 'properties.moreMany', { n: hidden.length })}</summary>
            {hidden.map(renderRow)}
          </details>
        ) : null}
      </div>
    </div>
  )
}

/**
 * Uma versão da nota, só de leitura. `differs`: as chaves (em NFC) que não são iguais na outra
 * metade. Sem os `cssclasses` da nota: uma classe que alarga a página não cabe numa metade.
 */
export function HistoryNote({ rendered, differs, scope }: {
  rendered: VersionView['rendered']
  differs: ReadonlySet<string>
  scope: string
}) {
  const { t } = useI18n()
  const segments = useMemo(() => parseHtmlSegments(rendered.html, { properties: true }), [rendered.html])
  if (rendered.raw !== null) {
    return (
      <div className="vault-history-note">
        <p className="vault-history-message">{t('history.raw')}</p>
        <pre className="vault-history-raw">{rendered.raw}</pre>
      </div>
    )
  }
  return (
    <div className="vault-history-note">
      {rendered.css ? <style>{scopedCss(rendered.css, scope)}</style> : null}
      {segments.map((seg, i) => {
        if (seg.type === 'banner') return <InertHtml key={i} html={seg.html} className="vault-banner-wrap" scope={scope} />
        if (seg.type === 'html') return <InertHtml key={i} html={seg.html} className="vault-article" scope={scope} />
        if (seg.type === 'properties' && rendered.properties.length > 0) {
          return (
            <div key={i} className="vault-article vault-properties-wrap">
              <HistoryProperties rows={rendered.properties} differs={differs} scope={scope} />
            </div>
          )
        }
        // O Dataview não roda numa versão antiga, e ela não tem comentários.
        return null
      })}
    </div>
  )
}
