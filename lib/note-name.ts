// Que nome uma nota nova pode ter: a regra do Obsidian, do Windows e da API de propriedades. Puro e
// sem imports: o seletor de relação a usa no navegador, e o servidor, antes de criar o arquivo.

// O temporário da escrita acrescenta ao nome o ponto, o `.md`, o sorteio e o `.tmp`, e o arquivo todo
// tem de caber em 255 bytes.
export const MAX_NOTE_NAME_BYTES = 200

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif)$/i

const FORBIDDEN_NAME = /[[\]|#^/\\]/
const FORBIDDEN_FILE_CHARS = /[<>:"?*\x00-\x1f\u0085\u2028\u2029]/
// Terminado assim, o link do nome levaria a outra nota ou a outro tipo de arquivo.
const VAULT_EXT = /\.(md|canvas|base)$/i
// Nome de dispositivo do Windows, com ou sem extensão (`nul.txt` também é o dispositivo).
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³]) *(\.|$)/i
// Metade de um par UTF-16: o disco a grava como outro caractere.
const LONE_SURROGATE = /\p{Cs}/u

/**
 * O Windows guarda este nome como está: não é dispositivo e não tem o ponto ou o espaço que ele tira do
 * fim. Vale para uma pasta que o app vai criar; os caracteres proibidos são do `safePagePath`.
 */
export const isPortableFolderName = (name: string): boolean =>
  name !== '' && name.trim() === name && !name.endsWith('.') && !DEVICE.test(name) && !LONE_SURROGATE.test(name)

/** `name` já aparado: um nome que o Obsidian e o Windows aceitam como nota e que a API aceita como item. */
export function isValidNoteName(name: string): boolean {
  if (!isPortableFolderName(name) || name.startsWith('.')) return false
  if (FORBIDDEN_NAME.test(name) || FORBIDDEN_FILE_CHARS.test(name)) return false
  if (new TextEncoder().encode(name).length > MAX_NOTE_NAME_BYTES) return false
  // A API recusaria o item: um link que termina em imagem vira o vault image.
  return !IMAGE_EXT.test(name) && !VAULT_EXT.test(name)
}
