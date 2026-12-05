// @vitest-environment jsdom
// O motivo de um build que falhou, no admin, nos dois idiomas: a linha de resumo do CLI começa com
// um prefixo em português, e o admin mostra o motivo com um rótulo seu, traduzido. Sem a linha de
// resumo (um builder antigo), mostra a última linha não vazia, como antes.
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'

const i18n = vi.hoisted(() => ({ locale: 'pt-BR' }))

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(getDict(i18n.locale), k, vars),
      locale: i18n.locale,
    }),
  }
})
vi.mock('next/navigation', () => ({ usePathname: () => '/admin/vaults' }))
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}))
vi.mock('@/components/shared/Topbar', () => ({ Topbar: () => null }))

import { getDict, translate } from '@/lib/i18n'
import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import { VaultDetailPanel } from '@/components/admin/VaultDetailPanel'
import type { VaultRow } from '@/lib/vault-admin'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  i18n.locale = 'pt-BR'
})

const NL = String.fromCharCode(10)
const vault = { slug: 'test-vault', name: 'Test Vault', path: 'vault-b', pageCount: 1, builtAt: null } as VaultRow
const label = (key: string) => translate(getDict(i18n.locale), key)

// O que o CLI escreve quando o build falha: o erro inteiro e, por último, a linha de resumo.
const WITH_SUMMARY = [
  "Build falhou: Error: EBUSY: resource busy or locked, open 'Notes/My Note.md'",
  '    at open (node:fs:1:1) {',
  "  code: 'EBUSY'",
  '}',
  "Build falhou: EBUSY: resource busy or locked, open 'Notes/My Note.md'",
  '',
].join(NL)
// Um builder antigo, sem a linha de resumo.
const WITHOUT_SUMMARY = ['Error: something else', '    at x (a.ts:1:1)', 'último motivo', '', ''].join(NL)

function stubRebuild(output: string) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/rebuild')) {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ ok: false, output }) })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ vaults: [vault] }) })
  }))
}

const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
}

async function buildAllDetail(): Promise<string | null> {
  render(<VaultsPageClient initialVaults={[vault]} currentUsername="admin" isAdmin />)
  await click(label('admin.vaults.buildAll'))
  await click(label('admin.buildAll.confirm'))
  const items = screen.getByRole('dialog').querySelectorAll('li.admin-error-text')
  return items.length ? items[0].textContent : null
}

async function panelMessage(): Promise<string | null> {
  render(<VaultDetailPanel vault={vault} onClose={() => {}} onSaved={() => {}} />)
  await click(label('admin.vaultDetail.rebuild'))
  return document.querySelector('p.admin-error-text')?.textContent ?? null
}

describe('Build all: o motivo da falha', () => {
  it('em inglês, com a linha de resumo: o rótulo em inglês e o motivo como vem', async () => {
    i18n.locale = 'en'
    stubRebuild(WITH_SUMMARY)
    expect(await buildAllDetail()).toBe("Test Vault: Build failed: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it('em português, com a linha de resumo: o rótulo em português', async () => {
    stubRebuild(WITH_SUMMARY)
    expect(await buildAllDetail()).toBe("Test Vault: Falha no build: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it.each(['en', 'pt-BR'])('sem a linha de resumo (%s): a última linha não vazia, como antes', async (locale) => {
    i18n.locale = locale
    stubRebuild(WITHOUT_SUMMARY)
    expect(await buildAllDetail()).toBe('Test Vault: último motivo')
  })
})

describe('Painel do vault: o motivo do rebuild que falhou', () => {
  it('em inglês, com a linha de resumo: o motivo sem o prefixo do CLI', async () => {
    i18n.locale = 'en'
    stubRebuild(WITH_SUMMARY)
    expect(await panelMessage()).toBe("Build failed: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it('em português, com a linha de resumo', async () => {
    stubRebuild(WITH_SUMMARY)
    expect(await panelMessage()).toBe("Falha no build: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it.each([
    ['en', 'Build failed: último motivo'],
    ['pt-BR', 'Falha no build: último motivo'],
  ])('sem a linha de resumo (%s): a última linha não vazia, como antes', async (locale, expected) => {
    i18n.locale = locale
    stubRebuild(WITHOUT_SUMMARY)
    expect(await panelMessage()).toBe(expected)
  })
})
