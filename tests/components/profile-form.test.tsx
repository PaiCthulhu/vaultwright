// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
    }),
  }
})

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/components/shared/ThemeToggle', () => ({ ThemeToggle: () => null }))
vi.mock('@/components/shared/LangToggle', () => ({ LangToggle: () => null }))

import { ProfileForm } from '@/components/profile/ProfileForm'
import { Topbar } from '@/components/shared/Topbar'

type Reply = { status: number; data?: unknown; type?: string }
let fetchMock: ReturnType<typeof vi.fn>

const response = ({ status, data = null, type = 'basic' }: Reply) =>
  ({ status, type, ok: status >= 200 && status < 300, json: async () => data }) as Response

beforeEach(() => {
  refresh.mockReset()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const field = () => screen.getByLabelText('Nome de exibição') as HTMLInputElement
const button = () => screen.getByRole('button')
const type = (value: string) => fireEvent.change(field(), { target: { value } })

describe('ProfileForm', () => {
  it('mostra o usuário só para leitura e o nome com teto de 80', () => {
    render(<ProfileForm username="ana" displayName="Ana" />)
    const user = screen.getByLabelText('Nome de usuário') as HTMLInputElement
    expect(user.value).toBe('ana')
    expect(user.readOnly).toBe(true)
    expect(field().value).toBe('Ana')
    expect(field().maxLength).toBe(80)
  })

  it('salva, mostra o valor normalizado, avisa e atualiza a página', async () => {
    let answer!: (r: Response) => void
    fetchMock.mockReturnValue(new Promise<Response>((r) => { answer = r }))
    render(<ProfileForm username="ana" displayName={null} />)
    type('  Ana Souza  ')
    button().focus()
    fireEvent.click(button())

    expect(button().getAttribute('aria-disabled')).toBe('true')
    expect((button() as HTMLButtonElement).disabled).toBe(false)
    expect(field().readOnly).toBe(true)
    fireEvent.click(button())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/profile')
    expect(init).toMatchObject({ method: 'PATCH', redirect: 'manual' })
    expect(JSON.parse(init.body)).toEqual({ displayName: '  Ana Souza  ' })

    await act(async () => answer(response({ status: 200, data: { displayName: 'Ana Souza' } })))
    expect(field().value).toBe('Ana Souza')
    expect(screen.getByRole('status').textContent).toBe('Perfil salvo.')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(button().getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(button())

    // Mexer no campo tira o aviso, que já não vale
    type('Ana')
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('nome tirado deixa o campo vazio', async () => {
    fetchMock.mockResolvedValue(response({ status: 200, data: { displayName: null } }))
    render(<ProfileForm username="ana" displayName="Ana" />)
    type('   ')
    fireEvent.click(button())
    await waitFor(() => expect(field().value).toBe(''))
  })

  it.each([
    ['401', { status: 401 }, /sessão expirou/],
    ['redirecionamento', { status: 0, type: 'opaqueredirect' }, /sessão expirou/],
    ['400', { status: 400, data: { code: 'display-name-invalid' } }, /não é válido/],
    ['500', { status: 500 }, /Não foi possível salvar/],
    ['200 sem corpo', { status: 200 }, /Não foi possível salvar/],
  ] as [string, Reply, RegExp][])('erro %s', async (_, reply, message) => {
    fetchMock.mockResolvedValue(response(reply))
    render(<ProfileForm username="ana" displayName="Ana" />)
    type('Outra')
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(message))
    expect(field().value).toBe('Outra')
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('falha de rede', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    render(<ProfileForm username="ana" displayName="Ana" />)
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/sem conexão/))
  })

  it('429: espera avisando, reenvia e, se não passar, mostra o erro', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue(response({ status: 429, data: { retryAfterMs: 5000 } }))
    render(<ProfileForm username="ana" displayName="Ana" />)
    await act(async () => { fireEvent.click(button()) })
    expect(screen.getByRole('status').textContent).toMatch(/Tentando de novo/)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
    expect(screen.getByRole('alert').textContent).toMatch(/ocupado/)
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('desmontado durante o envio, não atualiza a página', async () => {
    let answer!: (r: Response) => void
    fetchMock.mockReturnValue(new Promise<Response>((r) => { answer = r }))
    const view = render(<ProfileForm username="ana" displayName="Ana" />)
    fireEvent.click(button())
    view.unmount()
    await act(async () => answer(response({ status: 200, data: { displayName: 'Ana' } })))
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('Topbar', () => {
  it('o nome é um link para o perfil e não estoura em tela estreita', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    render(<Topbar username="ana" isAdmin={false} />)
    const link = screen.getByRole('link', { name: /ana/ })
    expect(link.getAttribute('href')).toBe('/profile')
    expect(link.className).toContain('truncate')
    expect(link.getAttribute('title')).toBe('Perfil de ana')
  })
})
