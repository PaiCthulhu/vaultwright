export const DISPLAY_NAME_MAX = 80

// Código das respostas que recusam o nome: a tela o traduz
export const DISPLAY_NAME_INVALID = 'display-name-invalid'

// Nome de exibição do usuário: opcional, texto simples de uma linha.
export function validateDisplayName(input: unknown): { value: string | null } | { error: string } {
  if (input === null) return { value: null }
  if (typeof input !== 'string') return { error: 'displayName deve ser texto ou null' }
  const value = input.trim()
  if (value === '') return { value: null }
  if (value.length > DISPLAY_NAME_MAX) {
    return { error: `displayName deve ter no máximo ${DISPLAY_NAME_MAX} caracteres` }
  }
  // U+200C e U+200D passam: compõem emoji e várias escritas
  if (/[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]|(?![\u200c\u200d])\p{Cf}/u.test(value)) {
    return { error: 'displayName não pode ter caracteres de controle ou invisíveis' }
  }
  if (/^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]+$/u.test(value)) {
    return { error: 'displayName precisa de algum caractere visível' }
  }
  return { value }
}
