// @vitest-environment jsdom
// O seletor de capa do painel do vault: busca entre as imagens do vault, com a lista pelo teclado.
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
      locale: 'pt-BR',
    }),
  }
})

import { CoverPicker } from '@/components/admin/CoverPicker'
import { VaultDetailPanel } from '@/components/admin/VaultDetailPanel'
import type { VaultRow } from '@/lib/vault-admin'

type Body = { images: string[]; matched: number; total: number }

function reply(body: Body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// Digita e deixa passar o debounce de 150 ms e as promessas da resposta.
async function type(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200)
  })
}

const combo = () => screen.getByRole('combobox')

describe('CoverPicker', () => {
  it('vault novo: sem busca, só o aviso para salvar antes', () => {
    render(<CoverPicker slug={null} value="" onChange={() => {}} inputId="c" />)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText('Salve o vault para escolher a capa')).toBeTruthy()
  })

  it('capa atual: miniatura pela rota do admin; Remover limpa e foca a busca', async () => {
    fetchMock.mockResolvedValue(reply({ images: [], matched: 0, total: 0 }))
    const onChange = vi.fn()
    const { container } = render(
      <CoverPicker slug="my-vault" value="Imagens/capa #1.png" onChange={onChange} inputId="c" />,
    )
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      '/api/admin/vaults/my-vault/image?path=Imagens%2Fcapa%20%231.png',
    )
    expect(screen.getByText('Imagens/capa #1.png')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }))
    expect(onChange).toHaveBeenCalledWith('')
    expect(document.activeElement).toBe(combo())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  })

  it('miniatura que falha ao carregar some, e a linha segue com o caminho e o Remover', async () => {
    fetchMock.mockResolvedValue(reply({ images: [], matched: 0, total: 0 }))
    const { container } = render(
      <CoverPicker slug="my-vault" value="imagens/capa.png" onChange={() => {}} inputId="c" />,
    )
    const img = container.querySelector('img')!
    fireEvent.error(img)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('imagens/capa.png')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remover' })).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  })

  it('sem capa mostra "Sem capa"', () => {
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    expect(screen.getByText('Sem capa')).toBeTruthy()
  })

  it('busca ao digitar: um fetch com redirect manual, opções com miniatura e o pé', async () => {
    fetchMock.mockResolvedValue(reply({ images: ['Imagens/capa.png', 'Imagens/capa 2.png'], matched: 2, total: 9 }))
    const { container } = render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'capa')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/admin/vaults/my-vault/images?q=capa')
    expect(init.redirect).toBe('manual')
    expect(screen.getAllByRole('option')).toHaveLength(2)
    const srcs = Array.from(container.querySelectorAll('[role="option"] img')).map((i) => i.getAttribute('src'))
    expect(srcs).toEqual([
      '/api/admin/vaults/my-vault/image?path=Imagens%2Fcapa.png',
      '/api/admin/vaults/my-vault/image?path=Imagens%2Fcapa%202.png',
    ])
    expect(screen.getByText('2 de 2 imagens')).toBeTruthy()
  })

  it('busca ao focar, sem digitar', async () => {
    fetchMock.mockResolvedValue(reply({ images: ['a.png'], matched: 1, total: 1 }))
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await act(async () => {
      combo().focus()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/vaults/my-vault/images?q=')
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('lista cortada: o pé pede para filtrar', async () => {
    const images = Array.from({ length: 50 }, (_, i) => `Imagens/${i}.png`)
    fetchMock.mockResolvedValue(reply({ images, matched: 120, total: 120 }))
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'i')
    expect(screen.getByText('50 de 120 imagens · digite para filtrar')).toBeTruthy()
  })

  it('setas e Enter escolhem; Esc fecha sem tirar o foco', async () => {
    fetchMock.mockResolvedValue(reply({ images: ['a.png', 'b.png', 'c.png'], matched: 3, total: 3 }))
    const onChange = vi.fn()
    render(<CoverPicker slug="my-vault" value="" onChange={onChange} inputId="c" />)
    combo().focus()
    await type(combo(), 'x')
    fireEvent.keyDown(combo(), { key: 'ArrowDown' })
    fireEvent.keyDown(combo(), { key: 'ArrowDown' })
    expect(combo().getAttribute('aria-activedescendant')).toBe(screen.getAllByRole('option')[1].id)
    fireEvent.keyDown(combo(), { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('b.png')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect((combo() as HTMLInputElement).value).toBe('')

    await type(combo(), 'y')
    expect(screen.getByRole('listbox')).toBeTruthy()
    fireEvent.keyDown(combo(), { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(combo())
  })

  it('clique numa opção escolhe', async () => {
    fetchMock.mockResolvedValue(reply({ images: ['a.png', 'b.png'], matched: 2, total: 2 }))
    const onChange = vi.fn()
    render(<CoverPicker slug="my-vault" value="" onChange={onChange} inputId="c" />)
    await type(combo(), 'x')
    fireEvent.mouseDown(screen.getAllByRole('option')[0])
    expect(onChange).toHaveBeenCalledWith('a.png')
  })

  it('resposta 500 mostra o erro; lista vazia mostra o vazio', async () => {
    fetchMock.mockResolvedValueOnce(reply({ images: [], matched: 0, total: 0 }, 500))
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'x')
    expect(screen.getByText('Não foi possível ler as imagens do vault')).toBeTruthy()

    fetchMock.mockResolvedValueOnce(reply({ images: [], matched: 0, total: 4 }))
    await type(combo(), 'xy')
    expect(screen.getByText('Nenhuma imagem com esse nome')).toBeTruthy()
  })

  it('resposta antiga que chega depois da nova não vence', async () => {
    let resolveA!: (r: Response) => void
    let resolveAB!: (r: Response) => void
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((r) => (resolveA = r)))
      .mockImplementationOnce(() => new Promise<Response>((r) => (resolveAB = r)))
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'a')
    await type(combo(), 'ab')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => {
      resolveAB(reply({ images: ['ab.png'], matched: 1, total: 5 }))
    })
    await act(async () => {
      resolveA(reply({ images: ['a1.png', 'a2.png'], matched: 2, total: 5 }))
    })
    const opts = screen.getAllByRole('option')
    expect(opts).toHaveLength(1)
    expect(opts[0].textContent).toContain('ab.png')
  })
})

describe('CoverPicker: teclado, foco e leitor de tela', () => {
  const three = () => reply({ images: ['a.png', 'b.png', 'c.png'], matched: 3, total: 3 })

  it('duas digitações a menos de 150 ms dão um só fetch', async () => {
    fetchMock.mockResolvedValue(three())
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    fireEvent.change(combo(), { target: { value: 'a' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    fireEvent.change(combo(), { target: { value: 'ab' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/vaults/my-vault/images?q=ab')
  })

  it('desmontar aborta o pedido em andamento', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    const { unmount } = render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'a')
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    unmount()
    expect(signal.aborted).toBe(true)
  })

  it('trocar de vault no painel aborta o pedido do vault anterior', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    const row = (slug: string) => ({ slug, name: slug, path: slug, pageCount: 1, builtAt: null }) as unknown as VaultRow
    const props = { onClose: () => {}, onSaved: () => {} }
    const { rerender } = render(<VaultDetailPanel vault={row('my-vault')} {...props} />)
    await type(screen.getByRole('combobox'), 'a')
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal
    rerender(<VaultDetailPanel vault={row('test-vault')} {...props} />)
    expect(signal.aborted).toBe(true)
  })

  it('Enter sem opção ativa não escolhe nada', async () => {
    fetchMock.mockResolvedValue(three())
    const onChange = vi.fn()
    render(<CoverPicker slug="my-vault" value="" onChange={onChange} inputId="c" />)
    await type(combo(), 'x')
    fireEvent.keyDown(combo(), { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('ArrowDown com a lista fechada abre e carrega a busca atual', async () => {
    fetchMock.mockResolvedValue(three())
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    expect(combo().getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      fireEvent.keyDown(combo(), { key: 'ArrowDown' })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(combo().getAttribute('aria-expanded')).toBe('true')
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('ArrowDown depois do Esc carrega o texto atual, não o de antes', async () => {
    fetchMock.mockResolvedValue(three())
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'a')
    fireEvent.change(combo(), { target: { value: 'ab' } })
    fireEvent.keyDown(combo(), { key: 'Escape' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      fireEvent.keyDown(combo(), { key: 'ArrowDown' })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][0]).toBe('/api/admin/vaults/my-vault/images?q=ab')
  })

  it('perder o foco fecha a lista', async () => {
    fetchMock.mockResolvedValue(three())
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'x')
    expect(screen.getByRole('listbox')).toBeTruthy()
    fireEvent.blur(combo())
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('a opção ativa entra na vista', async () => {
    fetchMock.mockResolvedValue(three())
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'x')
    fireEvent.keyDown(combo(), { key: 'ArrowUp' })
    const last = screen.getAllByRole('option')[2]
    expect(scroll.mock.contexts.at(-1)).toBe(last)
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' })
  })

  it('a lista existe enquanto carrega, com nome, e a opção tem nome com o caminho', async () => {
    let resolve!: (r: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((r) => (resolve = r)))
    render(
      <>
        <span id="lbl">Imagem de capa</span>
        <CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" labelId="lbl" />
      </>,
    )
    await type(combo(), 'x')
    expect(screen.getByRole('listbox', { name: 'Imagem de capa' })).toBeTruthy()
    await act(async () => {
      resolve(reply({ images: ['Imagens/capa.png'], matched: 1, total: 1 }))
    })
    expect(screen.getByRole('option', { name: 'Imagens/capa.png' })).toBeTruthy()
  })

  it('a falha vai para uma região de alerta, com a lista ainda presente', async () => {
    fetchMock.mockResolvedValue(reply({ images: [], matched: 0, total: 0 }, 500))
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'x')
    expect(screen.getByRole('alert').textContent).toBe('Não foi possível ler as imagens do vault')
    expect(screen.getByRole('listbox')).toBeTruthy()
  })

  it('o pé e o vazio ficam numa região de status', async () => {
    fetchMock.mockResolvedValue(reply({ images: [], matched: 0, total: 3 }))
    render(<CoverPicker slug="my-vault" value="" onChange={() => {}} inputId="c" />)
    await type(combo(), 'x')
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('Nenhuma imagem com esse nome')
    expect(status.textContent).toContain('0 de 0 imagens')
  })
})

describe('VaultDetailPanel com o seletor de capa', () => {
  const row = (slug: string) =>
    ({ slug, name: slug, path: `p-${slug}`, pageCount: 1, builtAt: null, coverImage: '' }) as unknown as VaultRow

  it('trocar de vault recomeça a busca: vazia e com a lista fechada', async () => {
    fetchMock.mockResolvedValue(reply({ images: ['a.png'], matched: 1, total: 1 }))
    const props = { onClose: () => {}, onSaved: () => {} }
    const { rerender } = render(<VaultDetailPanel vault={row('my-vault')} {...props} />)
    const input = screen.getByRole('combobox')
    await type(input, 'abc')
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('abc')
    expect(screen.getByRole('listbox')).toBeTruthy()

    rerender(<VaultDetailPanel vault={row('test-vault')} {...props} />)
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('vault novo: o rótulo não aponta para um id que não existe', () => {
    render(<VaultDetailPanel vault={null} onClose={() => {}} onSaved={() => {}} />)
    expect(screen.getByText('Imagem de capa').getAttribute('for')).toBeNull()
  })

  it('o rótulo da capa aponta para a busca', () => {
    render(<VaultDetailPanel vault={row('my-vault')} onClose={() => {}} onSaved={() => {}} />)
    expect(screen.getByLabelText('Imagem de capa')).toBe(screen.getByRole('combobox'))
  })
})
