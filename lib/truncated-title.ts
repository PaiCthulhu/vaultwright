// O nome da propriedade fica numa linha só, com reticências. O nome completo vai para o `title`
// só quando está cortado (mouse ou foco), para o tooltip não repetir o que já está inteiro na tela.
export function truncatedTitle(el: HTMLElement): void {
  if (el.scrollWidth > el.clientWidth) el.title = el.textContent ?? ''
  else el.removeAttribute('title')
}
