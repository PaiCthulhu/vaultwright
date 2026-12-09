/**
 * Regras de URL compartilhadas pelo render restrito de comentários, pela limpeza do HTML do
 * Dataview e pelo resolvedor de imagens (`builder/image-handler.ts`). Funções puras, sem
 * dependência.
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

// Segmento de caminho que o navegador lê como `.` ou `..`: `.`, `..` e as formas com `%2e`, em
// qualquer caixa, depois de tirar tab e quebra de linha.
export function isDotSegment(seg: string): boolean {
  const s = seg.replace(/[\t\n\r]/g, '').replace(/%2e/gi, '.')
  return s === '.' || s === '..'
}

// O caminho da URL tem segmento de ponto, lido como o navegador lê: a URL limpa (`cleanUrl`), `\`
// valendo `/`, e o caminho acabando no primeiro `?` ou `#`. Num endereço que começa por um prefixo
// (`/vault-assets/<slug>/`), um segmento assim faz o navegador sair dele antes de pedir.
export function hasDotSegment(raw: string): boolean {
  const url = cleanUrl(raw).replace(/\\/g, '/')
  const end = url.search(/[?#]/)
  return (end < 0 ? url : url.slice(0, end)).split('/').some(isDotSegment)
}

// `src` de imagem do vault, o que o resolvedor de imagens escreve: relativo, começando por
// `/vault-assets/` e sem segmento de ponto. Qualquer outro endereço relativo seria um GET de mesma
// origem, com o cookie de quem lê, a outra rota do site.
export function isVaultAssetSrc(raw: string): boolean {
  return isRelativeUrl(raw) && cleanUrl(raw).replace(/\\/g, '/').startsWith('/vault-assets/') && !hasDotSegment(raw)
}
