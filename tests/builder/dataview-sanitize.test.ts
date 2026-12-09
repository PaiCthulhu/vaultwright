import { describe, it, expect, vi, afterEach } from 'vitest'
import { fromHtml } from 'hast-util-from-html'
import type { Element, Nodes } from 'hast'
import { sanitizeDataviewHtml, MAX_DATAVIEW_NESTING } from '../../builder/dataview-sanitize'

// Uma falha do `sanitize` sob comando, para o caminho do `catch` (M4); fora disso, o de verdade.
const falha = vi.hoisted(() => ({ ligada: false }))
vi.mock('hast-util-sanitize', async importOriginal => {
  const real = await importOriginal<typeof import('hast-util-sanitize')>()
  return {
    ...real,
    sanitize: (...args: Parameters<typeof real.sanitize>) => {
      if (falha.ligada) throw new Error('falha de teste')
      return real.sanitize(...args)
    },
  }
})

afterEach(() => {
  falha.ligada = false
  vi.restoreAllMocks()
})

function elements(html: string): { tag: string; props: Record<string, unknown> }[] {
  const out: { tag: string; props: Record<string, unknown> }[] = []
  const walk = (n: Nodes) => {
    if (n.type === 'element') out.push({ tag: (n as Element).tagName, props: { ...(n as Element).properties } })
    if ('children' in n) for (const c of n.children) walk(c)
  }
  walk(fromHtml(html, { fragment: true }))
  return out
}
function text(html: string): string {
  let s = ''
  const walk = (n: Nodes) => {
    if (n.type === 'text') s += n.value
    if ('children' in n) for (const c of n.children) walk(c)
  }
  walk(fromHtml(html, { fragment: true }))
  return s
}

describe('sanitizeDataviewHtml', () => {
  it('texto sem < volta igual', () => expect(sanitizeDataviewHtml('Tom & Jerry &amp; [[x]] **y**')).toBe('Tom & Jerry &amp; [[x]] **y**'))
  it('link interno volta igual', () => { const s = '<a href="/vault/my-vault/Notes/My%20Note">My Note</a>'; expect(sanitizeDataviewHtml(s)).toBe(s) })
  it('HTML simples volta igual', () => { const s = '<b>negrito</b> e <i>itálico</i>'; expect(sanitizeDataviewHtml(s)).toBe(s) })
  it('tira o handler', () =>
    expect(elements(sanitizeDataviewHtml('<img src=/vault-assets/v/x.png onerror=alert(1)>'))).toEqual([{ tag: 'img', props: { src: '/vault-assets/v/x.png' } }]))
  // Um src relativo qualquer seria um GET de mesma origem com o cookie de quem lê.
  it.each([
    'x', '/api/auth/me', '../../api/x', '/vault-assets/v/../../api/x', '/vault-assets/v/%2e%2e/%2E./api/x',
    '/vault-assets/v/..#x', '/vault-assets/v/.. ', '\\vault-assets\\v\\..\\x', '/vault/v/Nota', '/VAULT-ASSETS/v/a.png',
  ])('src relativo fora das imagens do vault %j sai', s =>
    expect(elements(sanitizeDataviewHtml(`<img src="${s}">`))).toEqual([{ tag: 'img', props: {} }]))
  it.each(['/vault-assets/v/a.png', '/vault-assets/v/Pasta com espaço/a b.png', '/vault-assets/v/x.png?a=../b'])('src de imagem do vault %j fica', s =>
    expect(elements(sanitizeDataviewHtml(`<img src="${s}">`))[0].props.src).toBe(s))
  it('srcset de <source> sai', () =>
    expect(elements(sanitizeDataviewHtml('<picture><source srcset="/api/x 1x, /vault-assets/v/a.png 2x"><img src="/vault-assets/v/a.png"></picture>')))
      .toEqual([{ tag: 'picture', props: {} }, { tag: 'source', props: {} }, { tag: 'img', props: { src: '/vault-assets/v/a.png' } }]))
  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.example/x', '/\\evil.example'])('href %j sai', h =>
    expect(elements(sanitizeDataviewHtml(`<a href="${h}">x</a>`))).toEqual([{ tag: 'a', props: {} }]))
  it.each(['https://example.com/a?b=1&c=2', 'mailto:a@example.com', '#sec'])('href %j fica', h =>
    expect(elements(sanitizeDataviewHtml(`<a href="${h.replace(/&/g, '&amp;')}">x</a>`))[0].props.href).toBe(h))
  it.each(['https://example.com/x.png', '//e.example/x.png', 'data:image/png;base64,AA'])('src externo %j sai', s =>
    expect(elements(sanitizeDataviewHtml(`<img src="${s}">`))).toEqual([{ tag: 'img', props: {} }]))
  it('placeholder forjado perde class e data-*', () =>
    expect(elements(sanitizeDataviewHtml('<div class="dataview-result" data-type="list" data-result="WyJ4Il0=">x</div>'))).toEqual([{ tag: 'div', props: {} }]))
  it('sem class, id, name nem style', () =>
    expect(elements(sanitizeDataviewHtml('<pre><code class="language-mermaid">g</code></pre><span class="fixed inset-0 z-50" style="color:red" id="__next_f" name="n">t</span>')))
      .toEqual([{ tag: 'pre', props: {} }, { tag: 'code', props: {} }, { tag: 'span', props: {} }]))
  it('script e style saem com o conteúdo', () => {
    const out = sanitizeDataviewHtml('ok<script>alert(1)</script><style>*{}</style>')
    expect(elements(out)).toEqual([]); expect(text(out)).toBe('ok')
  })
  it('o DOM é o mesmo: & vira entidade numérica', () =>
    expect(sanitizeDataviewHtml('<b>Tom & Jerry</b>')).toBe('<b>Tom &#x26; Jerry</b>'))
  it('aninhamento enorme não lança e cai no fallback', () => {
    const out = sanitizeDataviewHtml('<b>'.repeat(3400) + 'x')
    expect(elements(out)).toEqual([])
    expect(text(out).startsWith('<b><b>')).toBe(true)
    expect(text(out).endsWith('<b>x')).toBe(true)
  })
  it('100 níveis mantêm os elementos; 101 caem no fallback', () => {
    expect(elements(sanitizeDataviewHtml('<i>'.repeat(MAX_DATAVIEW_NESTING) + 'x')).length).toBe(100)
    expect(elements(sanitizeDataviewHtml('<i>'.repeat(MAX_DATAVIEW_NESTING + 1) + 'x'))).toEqual([])
  })
  it('fallback sai escapado', () =>
    expect(sanitizeDataviewHtml('<b>'.repeat(101) + '"&')).toBe('&lt;b&gt;'.repeat(101) + '&quot;&amp;'))
  it('< solto vira texto', () => { const out = sanitizeDataviewHtml('a < b'); expect(elements(out)).toEqual([]); expect(text(out)).toBe('a < b') })
  // S4: o `defaultSchema` não tem `noscript`; o elemento sai e o conteúdo fica, limpo.
  it('noscript não passa', () => {
    const out = sanitizeDataviewHtml('<noscript><b title="</noscript><img src=x onerror=alert(1)>">x</b></noscript>')
    expect(elements(out).map(e => e.tag)).toEqual(['b'])
    expect(out.startsWith('<b ')).toBe(true)
    expect(out).not.toContain('<noscript')
  })
  // M4: a falha da limpeza vira aviso no log, com a mensagem, e o valor sai como texto.
  it('falha da limpeza: avisa com a mensagem e cai no fallback', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    falha.ligada = true
    expect(sanitizeDataviewHtml('<b>"x"&</b>')).toBe('&lt;b&gt;&quot;x&quot;&amp;&lt;/b&gt;')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('falha de teste')
  })
})
