import matter from 'gray-matter'

export interface FrontmatterResult {
  frontmatter: Record<string, unknown>
  body: string
  title: string
}

// Frontmatter só em YAML, no builder e na API de comentários. O gray-matter escolhe o
// motor pela palavra depois do `---` (`---js`, `---json`, ...), e o de JavaScript roda o
// bloco com `eval` na máquina que lê o arquivo. Um arquivo posto no vault à mão, por um
// agente ou pelo serviço de sincronização não pode rodar código pelo frontmatter, e o
// Obsidian só lê YAML. Então qualquer outro motor é frontmatter ilegível.
const refuseEngine = (): never => {
  throw new Error('motor de frontmatter não aceito')
}
// Recusados antes de rodar: `javascript` e `json`, que vêm com o gray-matter, e `coffee`,
// que ele não traz mas reconhece por apelido (`coffeescript`, `cson`), caso alguém registre
// esse motor em `matter.engines`. Um nome sem motor registrado já lança sozinho.
const YAML_ONLY = { engines: { javascript: refuseEngine, coffee: refuseEngine, json: refuseEngine } }

// O motor declarado decide, não o conteúdo do bloco: o gray-matter não chama motor nenhum
// num bloco vazio ou só de comentários, e aceita como motor os nomes herdados de
// `Object.prototype` (`---valueOf`, `---constructor`). Os nomes que ele lê como YAML são
// `yaml` e `yml`, em qualquer caixa; sem nome declarado, é YAML. `matter('')` devolve o
// resultado sem `language`.
function isYaml(language: string | undefined): boolean {
  const name = (language || 'yaml').toLowerCase()
  return name === 'yaml' || name === 'yml'
}

/**
 * Separa o frontmatter YAML do corpo. Lança quando o frontmatter é ilegível: YAML
 * quebrado ou outro motor declarado depois do `---`. Nada do bloco é executado.
 */
export function parseYamlFrontmatter(content: string): matter.GrayMatterFile<string> {
  const file = matter(content, YAML_ONLY)
  if (!isYaml(file.language)) throw new Error(`motor de frontmatter não aceito: ${file.language}`)
  return file
}

// Limites do `frontmatterTooHeavy`. No pior caso medido logo abaixo deles, uma leitura leva cerca
// de 0,6 s e 70 MB; com 256 mil caracteres seriam 2,4 s e 200 MB.
export const MAX_FRONTMATTER_CHARS = 64 * 1024
export const MAX_FRONTMATTER_ALIASES = 100

// O que faz o js-yaml copiar: um alias (`*nome` onde o YAML pode ler um) e a chave de fusão (`<<`, a
// tag `!!merge` ou uma tag literal `!<…>`, com a chave escrita de outro jeito), que copia o mapa mesmo
// sem alias. Conta a mais (`*ênfase*` num texto, `<<` entre aspas), nunca a menos. Os espaços são os do
// YAML, não o `\s`: um U+00A0 ou um U+FEFF é nome de alias válido para o js-yaml. Sem repetição: é
// linear.
const EXPANDING_TOKEN = /(?<=^|[ \t\r\n[{,:?-])\*[^ \t\r\n[\]{},]|<<|!merge|!</g

/**
 * O frontmatter é grande demais, tem aliases demais ou uma diretiva `%TAG`, para ir ao parser? O
 * js-yaml já expande a fusão (`<<: *b`) e o alias dentro de chave (`? *k`) enquanto lê: poucas
 * dezenas de KB esgotam a memória, e esse erro do V8 derruba o processo sem passar por `catch`.
 * Então quem lê conteúdo qualquer dentro do servidor pergunta antes. Só olha o texto do bloco,
 * achado como o gray-matter o acha; sem frontmatter, false. O build e o `parseYamlFrontmatter` não
 * usam: aceitam o de sempre.
 */
export function frontmatterTooHeavy(content: string): boolean {
  const start = content.startsWith('\uFEFF') ? 1 : 0
  // Um quarto `-` faz da linha um traço comum, não a abertura.
  if (!content.startsWith('---', start) || content[start + 3] === '-') return false
  const close = content.indexOf('\n---', start + 3)
  // Sem fechamento, o bloco vai até o fim do arquivo.
  const end = close === -1 ? content.length : close
  if (end - (start + 3) > MAX_FRONTMATTER_CHARS) return true
  const block = content.slice(start + 3, end)
  // Uma diretiva `%TAG` dá outro nome à tag de fusão, que a contagem não veria. O js-yaml a aceita
  // no meio do bloco com o `---` entre `\r` soltos; nota nenhuma precisa dela.
  if (block.includes('%TAG')) return true
  // Um por vez, para parar no limite.
  const tokens = block.matchAll(EXPANDING_TOKEN)
  for (let n = 0; !tokens.next().done; ) if (++n > MAX_FRONTMATTER_ALIASES) return true
  return false
}

export function extractFrontmatter(content: string, filenameTitle: string): FrontmatterResult {
  try {
    const { data, content: body } = parseYamlFrontmatter(content)
    const title = (data.title as string | undefined) ?? filenameTitle
    return { frontmatter: data, body: body.trim(), title }
  } catch {
    // Frontmatter ilegível (YAML quebrado ou sem fechar, outro motor): o arquivo inteiro é o corpo.
    return { frontmatter: {}, body: content.trim(), title: filenameTitle }
  }
}

export function extractTags(frontmatter: Record<string, unknown>): string[] {
  const raw = frontmatter.tags ?? frontmatter.Tags ?? []
  if (Array.isArray(raw)) return raw.map(String)
  if (typeof raw === 'string') return [raw]
  return []
}
