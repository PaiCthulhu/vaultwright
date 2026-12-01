// Comparação de textos do vault em NFC. O macOS e algumas ferramentas gravam acento
// decomposto (NFD): "Ação" pode vir com o "ç" como "c" + cedilha. O texto gravado fica como
// está; só a comparação junta as duas formas. Puro, sem Node: roda no builder e no navegador.

export function nfc(s: string): string {
  return s.normalize('NFC')
}

/**
 * NFC e sem caixa: duas chaves são a mesma quando dão o mesmo `foldKey`. Serve de chave de
 * `Map` para juntar grafias sem comparar par a par. A minúscula de um texto NFC pode deixar de
 * ser NFC (raro): compõe de novo.
 */
export function foldKey(s: string): string {
  return nfc(nfc(s).toLowerCase())
}

/** Mesma chave, ignorando a forma (NFC/NFD) e a caixa. */
export function sameKey(a: string, b: string): boolean {
  return foldKey(a) === foldKey(b)
}

/**
 * A chave de `keys` que casa com `key`: a exata; senão a igual em NFC; senão a igual em NFC
 * sem caixa (a primeira, na ordem de `keys`). undefined quando nenhuma casa.
 */
export function findKey(keys: Iterable<string>, key: string): string | undefined {
  const list = [...keys]
  if (list.includes(key)) return key
  const n = nfc(key)
  const byForm = list.find(k => nfc(k) === n)
  if (byForm !== undefined) return byForm
  const f = foldKey(key)
  return list.find(k => foldKey(k) === f)
}
