// Texto que o leitor vê numa célula ou item do Dataview (HTML já limpo no build).
// Só string e regex, sem DOM nem módulo do Node: o cliente importa este arquivo.

const NOMEADAS: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ', // espaço comum, para o filtro achar com a tecla de espaço
}

function codePoint(n: number): string | null {
  // Fora do Unicode ou surrogate: String.fromCodePoint lançaria ou geraria lixo.
  if (!Number.isInteger(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null
  return String.fromCodePoint(n)
}

/** Tira as tags e decodifica as referências (uma passada só, então `&amp;lt;` vira `&lt;`). */
export function visibleText(html: string): string {
  const texto = html
    .replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g, '') // aspas de atributo podem ter `>`
    .replace(/&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g, (todo, hex, dec, nome) => {
      if (hex !== undefined) return codePoint(parseInt(hex, 16)) ?? todo
      if (dec !== undefined) return codePoint(parseInt(dec, 10)) ?? todo
      return Object.hasOwn(NOMEADAS, nome) ? NOMEADAS[nome] : todo
    })
  // Espaço sem quebra (`&nbsp;`, `&#160;`, `&#xA0;` ou o U+00A0 literal que o build escreve) vira espaço comum.
  return texto.replace(/\u00a0/g, ' ')
}
