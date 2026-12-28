// Regras do nome de usuário. Sem import de Node: o painel usa os códigos.
export const USERNAME_MAX = 64

export const USERNAME_ERRORS = {
  'username-required': 'username é obrigatório',
  'username-too-long': `username deve ter no máximo ${USERNAME_MAX} caracteres`,
  'username-edge-space': 'username não pode começar nem terminar com espaço',
  'username-invisible': 'username não pode ter caracteres de controle ou invisíveis',
} as const

export type UsernameErrorCode = keyof typeof USERNAME_ERRORS

// Corpo do 409 das rotas quando o nome já é de outra conta
export const USERNAME_TAKEN = { error: 'Username já existe', code: 'username-taken' } as const

// Nomes que só diferem na caixa ou na composição dos acentos são o mesmo nome
export function usernameKey(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

export function validateUsername(input: unknown): { value: string } | { error: string; code: UsernameErrorCode } {
  const fail = (code: UsernameErrorCode) => ({ error: USERNAME_ERRORS[code], code })
  if (typeof input !== 'string' || input === '') return fail('username-required')
  // Antes das pontas: `ana\n` é um invisível, não um espaço sobrando
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(input)) return fail('username-invisible')
  if (input !== input.trim()) return fail('username-edge-space')
  const value = input.normalize('NFC')
  if (value.length > USERNAME_MAX) return fail('username-too-long')
  return { value }
}

// A corrida que passou pela conferência do conflito para no índice único do banco
export function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE'
}
