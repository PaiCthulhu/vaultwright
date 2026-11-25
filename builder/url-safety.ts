/**
 * Regras de URL compartilhadas pelo render restrito de comentários e pela limpeza do HTML do
 * Dataview. Funções puras, sem dependência.
 */

// A URL como o navegador a lê antes de interpretá-la: tab, LF e CR somem de qualquer posição;
// espaço e controles C0 são aparados nas pontas.
export function cleanUrl(raw: string): string {
  return raw.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
}

// Mesma lógica do `sanitizeUri` do micromark: sem `:` (ou com `/`, `?`, `#` antes dele) a URL
// é relativa; senão o esquema tem de ser http, https ou mailto. Antes, a URL é limpa como o
// navegador a lê, e o que sobra começando com duas barras, normais ou invertidas em qualquer
// mistura (`//host`, `/\host`, `\\host`), é relativo ao protocolo: aponta para outro site.
export function isSafeUrl(raw: string): boolean {
  const url = cleanUrl(raw)
  if (/^[/\\]{2}/.test(url)) return false
  const colon = url.indexOf(':')
  if (colon < 0) return true
  const before = url.slice(0, colon)
  if (/[/?#]/.test(before)) return true
  return /^(https?|mailto)$/i.test(before)
}

// Sem esquema e sem começar por duas barras (protocolo relativo): só aponta para dentro do site.
export function isRelativeUrl(raw: string): boolean {
  const url = cleanUrl(raw)
  if (/^[/\\]{2}/.test(url)) return false
  const colon = url.indexOf(':')
  if (colon < 0) return true
  return /[/?#]/.test(url.slice(0, colon))
}

// `javascript:` ou `vbscript:` depois da limpeza do navegador, sem diferenciar caixa.
export function isScriptUrl(raw: string): boolean {
  return /^(javascript|vbscript):/i.test(cleanUrl(raw))
}
