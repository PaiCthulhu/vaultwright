// Identidade estável de uma conta: o UUID de `users.uid`, também gravado nos arquivos do cofre.
// Sem import de Node, porque o builder e o cliente também usam.
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isAccountId(v: unknown): v is string {
  return typeof v === 'string' && ACCOUNT_ID.test(v)
}
