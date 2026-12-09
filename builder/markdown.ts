import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkRehype from 'remark-rehype'
import rehypeRaw from 'rehype-raw'
import rehypeKatex from 'rehype-katex'
import rehypeSlug from 'rehype-slug'
import rehypeStringify from 'rehype-stringify'
import { rehypeSafeIds } from './anchor-id'
import { rehypeDvSlots, type DvSlots } from './dataview-slots'
import { rehypeTableScroll } from './table-scroll'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _processor: any = null

function getProcessor() {
  if (!_processor) {
    _processor = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkMath, { singleDollarTextMath: false })
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypeRaw)
      // Depois do rehype-raw (o marcador chega como HTML cru) e antes do katex e do slug (os
      // cabeçalhos do Dataview ganham id como os do corpo).
      .use(rehypeDvSlots)
      .use(rehypeKatex, { throwOnError: false, strict: false })
      .use(rehypeSlug)
      // Depois do slug e alcança também o HTML que o Dataview inseriu.
      .use(rehypeSafeIds)
      // No fim, para alcançar também a tabela em HTML cru e a que o Dataview inseriu.
      .use(rehypeTableScroll)
      .use(rehypeStringify)
  }
  return _processor
}

// `dvSlots` só vem do render de fora (corpo da página, nó de texto de canvas): é quando os
// marcadores da saída do Dataview viram os nós dos blocos. O arquivo vai em forma de objeto, para
// o processador seguir em cache.
export async function renderMarkdown(markdown: string, opts: { dvSlots?: DvSlots } = {}): Promise<string> {
  const result = await getProcessor().process({ value: markdown, data: { dvSlots: opts.dvSlots } })
  return String(result)
}
