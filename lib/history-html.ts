// O HTML de uma versão antiga, pronto para a janela do histórico: igual na tela, sem nada que aja.
// Só no navegador (usa o DOM). A janela mostra duas versões por cima da própria página, então:
//   - links não levam a lugar nenhum, e nada além do rolar e do abrir um `<details>` pega o foco;
//   - ids e nomes saem: repetidos, quebrariam as âncoras da página e juntariam grupos de rádio;
//   - o `<style>` escrito na nota vale só no lado dela, não na janela nem na página.
import type { TFunc } from '@/lib/i18n'

const CONTROLS = 'iframe, object, embed, video, audio, button, input, select, textarea, [contenteditable]'
const DROPPED = new Set(['name', 'tabindex', 'autofocus', 'accesskey'])
const LINK = new Set(['href', 'xlink:href', 'target'])

/** `scope`: o seletor do lado em que o HTML entra. */
export function inertHtml(html: string, t: TFunc, scope: string): string {
  // Num `template` nada carrega nem roda enquanto se mexe.
  const template = document.createElement('template')
  template.innerHTML = html
  for (const el of template.content.querySelectorAll('*')) {
    const tag = el.localName
    for (const { name } of Array.from(el.attributes)) {
      const drop = DROPPED.has(name) || /^on/i.test(name) || ((tag === 'a' || tag === 'area') && LINK.has(name)) ||
        // Dentro de um desenho o id é usado por ele mesmo (`url(#…)`).
        (name === 'id' && !el.closest('svg'))
      if (drop) el.removeAttribute(name)
    }
    if (el.matches(CONTROLS)) el.setAttribute('inert', '')
    if (tag === 'style') el.textContent = scopedCss(el.textContent ?? '', scope)
    const key = el.getAttribute('data-i18n')
    if (key) el.textContent = t(key)
  }
  return template.innerHTML
}

export const scopedCss = (css: string, scope: string): string => `@scope (${scope}) {\n${css}\n}`
