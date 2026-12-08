// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
    }),
  }
})

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))

import { LoginForm } from '@/components/login/LoginForm'

let reply: { status: number; body: () => Promise<unknown>; headers?: Record<string, string> } | Error

const notJson = async () => {
  throw new SyntaxError('não é JSON')
}
const emptyBody = async () => {
  throw new SyntaxError('Unexpected end of JSON input')
}

beforeEach(() => {
  router.push.mockClear()
  router.refresh.mockClear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (reply instanceof Error) throw reply
      return {
        ok: reply.status < 400,
        status: reply.status,
        headers: new Headers(reply.headers ?? {}),
        json: reply.body,
      }
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function submit() {
  const { container } = render(<LoginForm />)
  const inputs = container.querySelectorAll('input')
  fireEvent.change(inputs[0], { target: { value: 'ana' } })
  fireEvent.change(inputs[1], { target: { value: 'x' } })
  fireEvent.submit(container.querySelector('form')!)
}

describe('LoginForm', () => {
  it('429: espera do corpo, em segundos arredondados para cima', async () => {
    reply = { status: 429, body: async () => ({ error: 'x', retryAfterMs: 4_200 }), headers: { 'Retry-After': '9' } }
    submit()
    expect(await screen.findByText('Muitas tentativas. Tente de novo em 5 s.')).toBeTruthy()
    expect(router.push).not.toHaveBeenCalled()
  })

  it('429 sem retryAfterMs no corpo: usa o Retry-After', async () => {
    reply = { status: 429, body: async () => ({ error: 'x' }), headers: { 'Retry-After': '7' } }
    submit()
    expect(await screen.findByText('Muitas tentativas. Tente de novo em 7 s.')).toBeTruthy()
  })

  it('429 sem corpo JSON nem cabeçalho: 1 s', async () => {
    reply = { status: 429, body: notJson }
    submit()
    expect(await screen.findByText('Muitas tentativas. Tente de novo em 1 s.')).toBeTruthy()
  })

  it('401: usuário ou senha inválidos', async () => {
    reply = { status: 401, body: async () => ({ error: 'Credenciais inválidas' }) }
    submit()
    expect(await screen.findByText('Usuário ou senha inválidos')).toBeTruthy()
  })

  // Servidor fora (o proxy responde 502 vazio), erro do banco ou do bcrypt (500), corpo recusado:
  // nenhum deles é senha errada.
  it.each([
    ['502 com corpo vazio', 502, emptyBody],
    ['500 com corpo que não é JSON', 500, notJson],
    ['400 com JSON', 400, async () => ({ error: 'Campos obrigatórios ausentes' })],
    ['413 com JSON', 413, async () => ({ error: 'Requisição grande demais' })],
  ])('%s: indisponível, sem rejeição solta e com o botão de volta', async (_name, status, body) => {
    reply = { status, body }
    submit()
    expect(await screen.findByText('Não deu para entrar agora. Tente de novo em instantes.')).toBeTruthy()
    expect(screen.queryByText('Usuário ou senha inválidos')).toBeNull()
    expect(screen.getByRole('button', { name: 'Entrar' }).hasAttribute('disabled')).toBe(false)
    expect(router.push).not.toHaveBeenCalled()
  })

  it('fetch que lança: mensagem de conexão e o botão volta', async () => {
    reply = new TypeError('Failed to fetch')
    submit()
    expect(await screen.findByText('Não deu para entrar: sem conexão. Tente de novo.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Entrar' }).hasAttribute('disabled')).toBe(false)
    expect(router.push).not.toHaveBeenCalled()
  })

  it('200 com corpo que não é JSON ainda entra', async () => {
    reply = { status: 200, body: notJson }
    submit()
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/'))
    expect(router.refresh).toHaveBeenCalled()
    expect(screen.queryByText('Usuário ou senha inválidos')).toBeNull()
  })
})
