import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { dbGetUserByUsername } from '@/lib/db'
import { comparePassword, hashPassword, signToken, COOKIE_NAME, COOKIE_MAX_AGE } from '@/lib/auth'
import { readJsonObject } from '@/lib/json-body'
import { beginLogin } from '@/lib/login-limit'
import { tooMany } from '@/lib/too-many'

// Hash checked when the username doesn't exist, so the answer takes as long as for a real
// account. Made once, from a password nobody knows; on `globalThis` for the same reason as the
// build state (`lib/rebuild.ts`).
const DUMMY_KEY = Symbol.for('vault-viewer.login-dummy-hash')
type GlobalWithDummy = typeof globalThis & { [DUMMY_KEY]?: Promise<string> }

function dummyHash(): Promise<string> {
  const g = globalThis as GlobalWithDummy
  return (g[DUMMY_KEY] ??= hashPassword(randomUUID()).catch((e: unknown) => {
    // A failure isn't kept: the next attempt makes it again.
    g[DUMMY_KEY] = undefined
    throw e
  }))
}

export async function POST(request: NextRequest) {
  // JSON only, with a size cap: 415, 413 or 400 before the login limit is touched.
  const body = await readJsonObject(request)
  if (body instanceof NextResponse) return body
  const { username, password } = body
  if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
    return NextResponse.json({ error: 'Campos obrigatórios ausentes' }, { status: 400 })
  }

  const attempt = beginLogin(username)
  if (!attempt.ok) return tooMany(attempt.retryAfterMs)

  let user: ReturnType<typeof dbGetUserByUsername>
  let valid: boolean
  try {
    // Started before the lookup and awaited on both branches, so the first request of the
    // process pays for making it whether the name exists or not. `settled` never rejects and
    // keeps a failure from going unhandled on the paths that don't use the hash.
    const dummy = dummyHash()
    const settled = dummy.then(() => undefined, () => undefined)
    // Como veio primeiro (conta antiga fora de NFC); depois em NFC, como os nomes são gravados.
    const nfc = username.normalize('NFC')
    user = dbGetUserByUsername(username) ?? (nfc !== username ? dbGetUserByUsername(nfc) : undefined)
    let hash: string
    if (user) {
      await settled
      hash = user.password_hash
    } else {
      hash = await dummy
    }
    valid = await comparePassword(password, hash)
  } catch (e) {
    attempt.end('error')
    throw e
  }

  // Same error for username and password — don't reveal which is wrong
  if (!user || !valid) {
    const wait = attempt.end('failure')
    if (wait > 0) {
      // What was typed as the username of an account that doesn't exist may be a password.
      const name = user ? JSON.stringify(user.username) : 'nome desconhecido'
      console.warn('[login] conta em espera por ' + Math.ceil(wait / 1000) + ' s: ' + name)
    }
    return NextResponse.json({ error: 'Credenciais inválidas' }, { status: 401 })
  }

  attempt.end('success')
  const token = await signToken({
    userId: user.id,
    username: user.username,
    isAdmin: Boolean(user.is_admin),
  })

  const response = NextResponse.json({ success: true })
  response.cookies.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: COOKIE_MAX_AGE,
    path: '/',
  })
  return response
}
