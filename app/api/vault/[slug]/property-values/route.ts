import { NextRequest, NextResponse } from 'next/server'
import { editorSession, json } from '@/lib/vault-session'
import { getBaseValues, getPropertyRelation, getPropertyValues, indexKey } from '@/lib/vault'

// Só lê: os valores já usados numa propriedade de lista, para sugerir na edição. Com `base`
// (o caminho do `.base` da nota), as opções da base seguidas dos valores usados nela
// (`base-values.json`); sem índice para a base (build antigo), o índice geral. Numa relação,
// também as notas do alvo dela, na base ou no geral, e os lugares onde criar outra. A chave casa
// exata, depois em NFC, depois sem caixa (`findKey`).
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params
  const session = await editorSession(slug)
  if (session instanceof NextResponse) return session

  const key = request.nextUrl.searchParams.get('key')
  if (!key) return json({ error: 'key ausente' }, 400)

  const base = request.nextUrl.searchParams.get('base')
  const index = (base !== null ? getBaseValues(slug, base) : null) ?? getPropertyValues(slug)
  const found = indexKey(index, key)
  const values = found === undefined ? [] : index[found]
  const relation = getPropertyRelation(slug, key, base ?? undefined)
  return json(relation ? { values, relation } : { values })
}
