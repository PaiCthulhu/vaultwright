import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  beginLogin, loginKey, resetLoginLimit, type LoginOutcome,
  LOGIN_FREE_FAILURES, LOGIN_WAIT_BASE_MS, LOGIN_WAIT_MAX_MS, LOGIN_FORGET_MS,
  LOGIN_MAX_NAMES, LOGIN_WINDOW_MS, LOGIN_WINDOW_MAX,
} from '@/lib/login-limit'

type Begin = ReturnType<typeof beginLogin>
type Passed = Extract<Begin, { ok: true }>

beforeEach(() => resetLoginLimit())
afterEach(() => vi.restoreAllMocks())

function passed(r: Begin): Passed {
  if (!r.ok) throw new Error('recusada: ' + r.retryAfterMs)
  return r
}

// Uma conferência inteira; devolve a espera que ela começou.
function attempt(name: string, now: number, outcome: LoginOutcome = 'failure'): number {
  return passed(beginLogin(name, now)).end(outcome, now)
}

// O mapa de contas, lido pelo mesmo símbolo do módulo.
function accounts(): Map<string, unknown> {
  const state = (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.login-limit')]
  return (state as { accounts: Map<string, unknown> }).accounts
}

const refused = (retryAfterMs: number) => ({ ok: false, retryAfterMs })

describe('constantes', () => {
  it('os números do desenho', () => {
    expect(LOGIN_FREE_FAILURES).toBe(5)
    expect(LOGIN_WAIT_BASE_MS).toBe(5_000)
    expect(LOGIN_WAIT_MAX_MS).toBe(300_000)
    expect(LOGIN_FORGET_MS).toBe(1_800_000)
    expect(LOGIN_MAX_NAMES).toBe(10_000)
    expect(LOGIN_WINDOW_MS).toBe(10_000)
    expect(LOGIN_WINDOW_MAX).toBe(20)
  })
})

describe('loginKey', () => {
  it('ignora maiúsculas e a forma do acento', () => {
    expect(loginKey('Ana')).toBe(loginKey('ana'))
    expect(loginKey('José')).toBe(loginKey('José'))
    expect(loginKey('JOSÉ')).toBe(loginKey('josé'))
    expect(loginKey('ana')).not.toBe(loginKey('bia'))
  })

  it('é sempre um SHA-256 em hexadecimal, por maior que seja o nome', () => {
    expect(loginKey('x'.repeat(1024 * 1024))).toMatch(/^[0-9a-f]{64}$/)
    expect(loginKey('__proto__')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('__proto__ e constructor são nomes comuns', () => {
    for (let i = 0; i < 5; i++) attempt('__proto__', 0)
    expect(beginLogin('__proto__', 0)).toEqual(refused(5_000))
    expect(beginLogin('constructor', 0).ok).toBe(true)
  })
})

describe('espera por conta', () => {
  it('cinco erros passam; depois do quinto, 5 s de espera', () => {
    for (let i = 0; i < 4; i++) expect(attempt('ana', 0)).toBe(0)
    expect(attempt('ana', 0)).toBe(5_000)
    expect(beginLogin('ana', 0)).toEqual(refused(5_000))
    expect(beginLogin('ana', 4_999)).toEqual(refused(1))
    expect(beginLogin('ana', 5_000).ok).toBe(true)
  })

  it('a mesma conta com outra grafia do nome', () => {
    for (let i = 0; i < 5; i++) attempt('José', 0)
    expect(beginLogin('JOSÉ', 0)).toEqual(refused(5_000))
  })

  it('esperas sucessivas dobram até 5 min', () => {
    let now = 0
    for (let i = 0; i < 4; i++) attempt('ana', now)
    const waits: number[] = []
    for (let i = 0; i < 8; i++) {
      const wait = attempt('ana', now)
      waits.push(wait)
      now += wait
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000])
  })

  it('tentativa durante a espera não estende a espera nem conta erro', () => {
    for (let i = 0; i < 5; i++) attempt('ana', 0)
    for (let t = 0; t < 5_000; t += 500) expect(beginLogin('ana', t)).toEqual(refused(5_000 - t))
    // a próxima falha é a 6ª, não a 16ª
    expect(attempt('ana', 5_000)).toBe(10_000)
  })

  it('sucesso zera', () => {
    for (let i = 0; i < 4; i++) attempt('ana', 0)
    expect(attempt('ana', 0, 'success')).toBe(0)
    for (let i = 0; i < 4; i++) expect(attempt('ana', 0)).toBe(0)
    expect(beginLogin('ana', 0).ok).toBe(true)
  })

  it('30 min sem erro: o registro some', () => {
    for (let i = 0; i < 5; i++) attempt('ana', 0)
    for (let i = 0; i < 5; i++) attempt('bia', 0)
    // exatamente 30 min depois do último erro, ainda conta
    expect(attempt('ana', LOGIN_FORGET_MS)).toBe(10_000)
    // passou de 30 min: cinco erros novos livres
    const later = LOGIN_FORGET_MS + 1
    for (let i = 0; i < 4; i++) expect(attempt('bia', later)).toBe(0)
    expect(attempt('bia', later)).toBe(5_000)
  })
})

describe('conferências em andamento', () => {
  it('20 em paralelo no mesmo nome: 5 passam, 15 esperam 1 s', () => {
    const results = Array.from({ length: 20 }, () => beginLogin('ana', 0))
    const ok = results.filter((r): r is Passed => r.ok)
    expect(ok).toHaveLength(5)
    expect(results.filter(r => !r.ok)).toEqual(Array.from({ length: 15 }, () => refused(1_000)))

    expect(ok.map(r => r.end('failure', 0))).toEqual([0, 0, 0, 0, 5_000])
    expect(beginLogin('ana', 4_000)).toEqual(refused(1_000))

    // espera vencida: uma conferência por vez
    const one = beginLogin('ana', 5_000)
    expect(one.ok).toBe(true)
    for (let i = 0; i < 5; i++) expect(beginLogin('ana', 5_000)).toEqual(refused(1_000))
    expect(passed(one).end('failure', 5_000)).toBe(10_000)
  })

  it('com menos de 5 erros, erros mais em andamento ficam abaixo de 5', () => {
    for (let i = 0; i < 3; i++) attempt('ana', 0)
    const a = beginLogin('ana', 0)
    const b = beginLogin('ana', 0)
    expect(a.ok && b.ok).toBe(true)
    expect(beginLogin('ana', 0)).toEqual(refused(1_000))
  })

  it("end('error') libera a vaga sem contar erro", () => {
    for (let i = 0; i < 4; i++) attempt('ana', 0)
    const r = passed(beginLogin('ana', 0))
    expect(beginLogin('ana', 0)).toEqual(refused(1_000))
    expect(r.end('error', 0)).toBe(0)
    // a vaga voltou, e a próxima falha é a 5ª
    expect(attempt('ana', 0)).toBe(5_000)
  })

  it('end chamado duas vezes conta uma', () => {
    const r = passed(beginLogin('ana', 0))
    expect(r.end('failure', 0)).toBe(0)
    expect(r.end('failure', 0)).toBe(0)
    for (let i = 0; i < 3; i++) expect(attempt('ana', 0)).toBe(0)
    expect(attempt('ana', 0)).toBe(5_000)
  })

  it('end duplicado não libera duas vagas', () => {
    const held = [beginLogin('ana', 0), beginLogin('ana', 0), beginLogin('ana', 0)]
    expect(held.every(r => r.ok)).toBe(true)
    const r = passed(beginLogin('ana', 0))
    r.end('error', 0)
    r.end('error', 0)
    // 3 em andamento: cabem mais 2
    expect(beginLogin('ana', 0).ok).toBe(true)
    expect(beginLogin('ana', 0).ok).toBe(true)
    expect(beginLogin('ana', 0)).toEqual(refused(1_000))
  })

  it('sucesso de uma conferência não perde a falha de outra em andamento', () => {
    for (let i = 0; i < 3; i++) attempt('ana', 0)
    const right = passed(beginLogin('ana', 0))
    const wrong = passed(beginLogin('ana', 0))
    right.end('success', 0)
    expect(wrong.end('failure', 0)).toBe(0)
    // um erro depois do sucesso: mais 3 livres, o 5º põe em espera
    for (let i = 0; i < 3; i++) expect(attempt('ana', 0)).toBe(0)
    expect(attempt('ana', 0)).toBe(5_000)
  })
})

describe('janela do servidor', () => {
  it('20 conferências de nomes diferentes passam; a 21ª espera a mais antiga sair', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 20; i++) expect(beginLogin('user-' + i, 0).ok).toBe(true)
    expect(beginLogin('user-20', 0)).toEqual(refused(10_000))
    expect(beginLogin('user-20', 4_000)).toEqual(refused(6_000))
    expect(beginLogin('user-20', 10_000).ok).toBe(true)
  })

  it('a espera conta da conferência mais antiga', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 10; i++) beginLogin('a-' + i, 0)
    for (let i = 0; i < 10; i++) beginLogin('b-' + i, 3_000)
    expect(beginLogin('c', 5_000)).toEqual(refused(5_000))
    // as de 0 saíram; as de 3 s ainda contam
    for (let i = 0; i < 10; i++) expect(beginLogin('d-' + i, 10_000).ok).toBe(true)
    expect(beginLogin('c', 10_000)).toEqual(refused(3_000))
  })

  it('recusa pela conta não gasta vaga da janela', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 5; i++) attempt('ana', 0) // 5 vagas
    const held = Array.from({ length: 5 }, () => beginLogin('bia', 0)) // 10 vagas
    expect(held.every(r => r.ok)).toBe(true)
    for (let i = 0; i < 30; i++) {
      expect(beginLogin('ana', 0)).toEqual(refused(5_000)) // em espera
      expect(beginLogin('bia', 0)).toEqual(refused(1_000)) // em andamento
    }
    for (let i = 0; i < 10; i++) expect(beginLogin('user-' + i, 0).ok).toBe(true) // 20 vagas
    expect(beginLogin('cid', 0)).toEqual(refused(10_000))
  })

  it('a recusa pela janela gera no máximo uma linha de log por janela', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 20; i++) beginLogin('user-' + i, 0)
    for (let i = 0; i < 5; i++) beginLogin('cid', 0)
    expect(beginLogin('cid', 9_999).ok).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[login] muitas tentativas no servidor')

    for (let i = 0; i < 20; i++) beginLogin('other-' + i, 10_000)
    expect(beginLogin('cid', 10_000).ok).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('teto de nomes', () => {
  // Uma conferência a cada 500 ms cabe na janela do servidor.
  const step = LOGIN_WINDOW_MS / LOGIN_WINDOW_MAX

  it('10.001 nomes com um erro cada: o primeiro foi esquecido', () => {
    for (let i = 0; i <= LOGIN_MAX_NAMES; i++) attempt('user-' + i, i * step)
    expect(accounts().size).toBe(LOGIN_MAX_NAMES)
    expect(accounts().has(loginKey('user-0'))).toBe(false)
    expect(accounts().has(loginKey('user-1'))).toBe(true)
    expect(accounts().has(loginKey('user-' + LOGIN_MAX_NAMES))).toBe(true)
  })

  it('sai o que foi tocado há mais tempo, não o mais antigo', () => {
    const slow = 600 // deixa uma vaga na janela para a conferência extra
    for (let i = 0; i <= LOGIN_MAX_NAMES; i++) {
      attempt('user-' + i, i * slow)
      if (i === 1_000) attempt('user-0', i * slow) // 10 min depois: ainda lembrado, tocado de novo
    }
    expect(accounts().size).toBe(LOGIN_MAX_NAMES)
    expect(accounts().has(loginKey('user-0'))).toBe(true)
    expect(accounts().has(loginKey('user-1'))).toBe(false)
  })
})
