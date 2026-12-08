// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { isUserBusy } from '@/lib/page-watch'

afterEach(() => {
  document.body.innerHTML = ''
})

function focused(tag: string, attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  document.body.appendChild(el)
  el.focus()
  return el
}

describe('isUserBusy', () => {
  it('menu de filtro aberto é ocupado', () => {
    const m = document.createElement('div')
    m.className = 'dv-filter-menu is-open'
    document.body.appendChild(m)
    expect(isUserBusy(document, -Infinity, 10_000)).toBe(true)
  })

  it('foco num input de texto com interação recente é ocupado', () => {
    focused('input', { type: 'text' })
    expect(isUserBusy(document, 1_000, 3_999)).toBe(true)
  })

  it('foco parado há 3 s não é ocupado', () => {
    focused('input', { type: 'text' })
    expect(isUserBusy(document, 1_000, 4_000)).toBe(false)
  })

  it('select e textarea contam', () => {
    focused('select')
    expect(isUserBusy(document, 0, 100)).toBe(true)
    document.body.innerHTML = ''
    focused('textarea')
    expect(isUserBusy(document, 0, 100)).toBe(true)
  })

  it('contenteditable conta', () => {
    focused('div', { contenteditable: 'true', tabindex: '0' })
    expect(isUserBusy(document, 0, 100)).toBe(true)
  })

  it('checkbox e botão não contam', () => {
    focused('input', { type: 'checkbox' })
    expect(isUserBusy(document, 0, 100)).toBe(false)
    document.body.innerHTML = ''
    focused('button')
    expect(isUserBusy(document, 0, 100)).toBe(false)
  })

  it('linha de propriedade em edição é ocupado, sem olhar a janela de interação', () => {
    document.body.innerHTML =
      '<details class="vault-properties"><div class="vault-prop is-editing"></div></details>'
    expect(isUserBusy(document, -Infinity, 10_000)).toBe(true)
  })

  it('linha de propriedade fora de edição não é ocupado', () => {
    document.body.innerHTML = '<details class="vault-properties"><div class="vault-prop"></div></details>'
    expect(isUserBusy(document, -Infinity, 10_000)).toBe(false)
  })
})

// Sem interação recente: só o que conta mesmo parado deixa o usuário ocupado.
const idle = () => isUserBusy(document, 0, 1e12)

describe('isUserBusy com o menu de propriedade', () => {
  it('menu de propriedade aberto conta, mesmo sem interação recente', () => {
    document.body.innerHTML = '<div class="vault-properties"><div class="vault-prop-keymenu is-open"></div></div>'
    expect(idle()).toBe(true)
  })

  it('formulário de nova propriedade aberto conta', () => {
    document.body.innerHTML = '<div class="vault-properties"><div class="vault-prop-add is-open"></div></div>'
    expect(idle()).toBe(true)
  })

  it('confirmação de operação aberta na faixa conta', () => {
    document.body.innerHTML = '<div class="vault-properties"><div class="vault-prop-op is-confirming"></div></div>'
    expect(idle()).toBe(true)
  })

  it('fechados não contam', () => {
    document.body.innerHTML =
      '<div class="vault-properties"><div class="vault-prop-keymenu"></div><div class="vault-prop-add"></div>' +
      '<div class="vault-prop-op"></div></div>'
    expect(idle()).toBe(false)
  })
})

// Uma escrita esperando para reenviar (429) marca o aviso com `.is-waiting`.
describe('isUserBusy com uma escrita esperando', () => {
  it('aviso de aguarde no bloco de propriedades conta, mesmo sem interação recente', () => {
    document.body.innerHTML = '<details class="vault-properties"><div class="vault-prop is-saving is-waiting"></div></details>'
    expect(idle()).toBe(true)
    document.body.innerHTML = '<details class="vault-properties"><p class="vault-prop-wait is-waiting"></p></details>'
    expect(idle()).toBe(true)
  })

  it('aviso de aguarde na faixa de comentários conta', () => {
    document.body.innerHTML = '<section class="vault-comments"><p class="vault-comment-wait is-waiting"></p></section>'
    expect(idle()).toBe(true)
  })

  it('sem a marca, ou fora dos dois lugares, não conta', () => {
    document.body.innerHTML =
      '<details class="vault-properties"><div class="vault-prop is-saving"></div></details>' +
      '<section class="vault-comments"><p class="vault-comment-error"></p></section>'
    expect(idle()).toBe(false)
    document.body.innerHTML = '<div class="is-waiting"></div>'
    expect(idle()).toBe(false)
  })
})
