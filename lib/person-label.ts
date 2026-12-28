// Como o histórico e as operações chamam a pessoa que fez algo. Sem import de Node: o cliente também usa.

/** `Ana Lima (@ana)`, ou só `ana` sem nome de exibição. */
export const personLabel = (username: string, displayName: string | null | undefined): string =>
  displayName ? `${displayName} (@${username})` : username

/**
 * Os nomes de agora, pelo id da conta. Sem id, ou de uma conta que não existe mais, vale o nome gravado,
 * sem procurar conta por ele: hoje ele pode ser de outra pessoa.
 */
export function personOf<U extends string | null>(
  people: ReadonlyMap<string, { username: string; displayName: string | null }>, who: { username: U; userUid: string | null },
): { username: U | string; displayName: string | null } {
  const now = who.userUid === null ? undefined : people.get(who.userUid)
  return now ?? { username: who.username, displayName: null }
}
