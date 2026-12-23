'use client'

import { useEffect, useState } from 'react'

// O que a página nova diz ao montar: uma nota que volta noutro caminho troca a página inteira, e a
// região de antes some com ela (como o foco, em `HistoryButton`).
let onNextPage: string | null = null

/** A próxima página a montar anuncia `key` (uma chave do dicionário). */
export function announceOnNextPage(key: string): void {
  onNextPage = key
}

/**
 * A chave do que a região `role="status"` da página diz agora, e quem a troca. A região fica sempre
 * montada, fora do que a janela deixa inerte: o leitor de tela só anuncia uma troca de texto.
 */
export function useAnnouncement(): [string | null, (key: string | null) => void] {
  const [key, setKey] = useState<string | null>(null)
  useEffect(() => {
    if (onNextPage === null) return
    // Uma região que já nasce com o texto não é anunciada.
    const timer = setTimeout(() => {
      setKey(onNextPage)
      onNextPage = null
    }, 100)
    return () => clearTimeout(timer)
  }, [])
  return [key, setKey]
}
