// Ajudas de DOM dos menus do bloco Propriedades (o menu de uma propriedade e a edição de uma
// opção, por cima da lista): a parte da janela que um menu pode ocupar e o andar do foco pelas
// setas de cima e de baixo.

/**
 * Onde começa, de cima, a parte da janela que um menu pode ocupar: embaixo da barra presa no alto
 * (a do app é um `header` `sticky`, por cima do conteúdo), que cobriria o topo do menu que sobe e o
 * campo que recebe o foco. Uma barra que não está presa não conta.
 */
export function topInset(): number {
  let inset = 0
  for (const bar of document.querySelectorAll<HTMLElement>('header')) {
    const position = getComputedStyle(bar).position
    if (position !== 'sticky' && position !== 'fixed') continue
    const r = bar.getBoundingClientRect()
    if (r.top <= 0 && r.bottom > inset) inset = r.bottom
  }
  return inset
}

/**
 * Leva o foco ao controle seguinte (`down`) ou anterior de `root` que casa com `selector`, na ordem
 * da tela, dando a volta nas pontas. Num grupo de rádios (as cores), a posição é a do grupo: só o
 * que recebe o Tab (`tabindex="0"`) entra no seletor. Devolve false quando não há controle.
 */
export function arrowFocus(root: HTMLElement, selector: string, down: boolean): boolean {
  const list = Array.from(root.querySelectorAll<HTMLElement>(selector))
  if (list.length === 0) return false
  let active = document.activeElement as HTMLElement | null
  if (active?.getAttribute('role') === 'radio') {
    active = active.parentElement?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ?? active
  }
  const i = list.indexOf(active as HTMLElement)
  const next = down ? (i + 1) % list.length : i <= 0 ? list.length - 1 : i - 1
  list[next].focus()
  return true
}
