import type { KeyboardEvent } from 'react'

/**
 * Handler de teclado de uma linha de tabela que abre um painel: Enter e Espaço abrem, como um
 * botão. Só a tecla na própria linha (não num controle dentro dela), e o Espaço não rola a página.
 */
export function openOnKey(open: () => void) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
    e.preventDefault()
    open()
  }
}
