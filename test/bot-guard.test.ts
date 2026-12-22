import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import { detectBot } from '../src/lib/bot-guard.ts'
import type { Bindings } from '../src/types.ts'

const call = async (path: string, init?: RequestInit) => {
  const ctx = createExecutionContext()
  const res = await worker.fetch(new Request(`https://api.test${path}`, init), env, ctx)
  await waitOnExecutionContext(ctx)
  return res
}

beforeAll(async () => {
  await env.FILES.put('meta/params.json', JSON.stringify({ https_db_version: 188 }))
  await env.FILES.put('json_db/config.json', JSON.stringify({ version_number: 188 }))
  await env.FILES.put('meta/catalog-bundle-files.zip', new Uint8Array([80, 75, 3, 4]))
  await env.FILES.put('meta/bundle-files.zip', new Uint8Array([80, 75, 3, 4]))
  await env.FILES.put('meta/manifest-files.json', JSON.stringify([]))
})

describe('robots.txt', () => {
  it('desautoriza toda indexação em /robots.txt', async () => {
    const res = await call('/robots.txt', {
      headers: { 'User-Agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toBe('User-agent: *\nDisallow: /\n')
  })
})

describe('bloqueio de robôs', () => {
  it.each([
    'Googlebot/2.1 (+http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; Bingbot/2.0; +http://www.bing.com/bingbot.htm)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
    'ClaudeBot/1.0; +claudebot@anthropic.com',
    'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
    'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
    'Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)',
    'CCBot/2.0 (https://commoncrawl.org/faq/)',
    'Scrapy/2.11.2 (+https://scrapy.org)',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/130.0.0.0 Safari/537.36',
    'WhatsApp/2.24.10 A',
    'zgrab/0.x',
  ])('bloqueia %s com 403 no-store antes do rate limit e do R2', async (ua) => {
    const storage = vi.fn(() => {
      throw new Error('Robô não deve ler o R2')
    })
    const limit = vi.fn(() => {
      throw new Error('Robô não deve consumir rate limit')
    })
    const bindings = {
      ...env,
      FILES: { get: storage, head: storage },
      RATE_LIMIT_GENERAL: { limit },
    } as unknown as Bindings
    const ctx = createExecutionContext()
    const res = await worker.fetch(
      new Request('https://api.test/db/catalog-bundle', { headers: { 'User-Agent': ua } }),
      bindings,
      ctx,
    )
    await waitOnExecutionContext(ctx)
    expect(res.status).toBe(403)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    expect(res.headers.get('x-bot-blocked')).toBe('user_agent')
    expect(await res.json()).toEqual({ error: 'Acesso não permitido' })
    expect(storage).not.toHaveBeenCalled()
    expect(limit).not.toHaveBeenCalled()
  })

  it('mantém /, /health, /version e rotas privadas de painel sem bloqueio por UA', async () => {
    const ua = 'Googlebot/2.1 (+http://www.google.com/bot.html)'
    expect((await call('/', { headers: { 'User-Agent': ua } })).status).toBe(200)
    expect((await call('/health', { headers: { 'User-Agent': ua } })).status).toBe(200)
    expect((await call('/version', { headers: { 'User-Agent': ua } })).status).toBe(200)
    expect((await call('/admin/users', { headers: { 'User-Agent': ua } })).status).toBe(401)
  })

  it.each([
    [
      'Better Stack / Better Uptime',
      'Better Stack Better Uptime Bot Mozilla/5.0 (compatible; https://betterstack.com/docs/uptime/uptime-monitoring/)',
    ],
    ['UptimeRobot', 'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)'],
    ['Pingdom', 'Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)'],
    [
      'StatusCake',
      'Mozilla/5.0 (Windows NT 6.2; WOW64) AppleWebKit/537.4 Chrome/98 Safari/537.4 (StatusCake)',
    ],
    ['Cloudflare Health Checks', 'Cloudflare-Healthchecks'],
  ])('permite monitor de uptime legítimo: %s', async (_label, ua) => {
    const headers = { 'User-Agent': ua }
    expect((await call('/', { headers })).status).toBe(200)
    expect((await call('/health', { headers })).status).toBe(200)
    expect((await call('/version', { headers })).status).toBe(200)
    expect((await call('/json_db/config', { headers })).status).toBe(200)

    const req = new Request('https://api.test/json_db/config', { headers })
    Object.defineProperty(req, 'cf', {
      value: { botManagement: { verifiedBot: true, score: 1 } },
    })
    expect(detectBot(req)).toBeNull()
  })

  it('permite preflight OPTIONS mesmo com UA de robô', async () => {
    const res = await call('/db/catalog-bundle', {
      method: 'OPTIONS',
      headers: { 'User-Agent': 'Googlebot/2.1' },
    })
    expect(res.status).toBe(204)
  })

  it.each([
    ['sem User-Agent (Electron jsonCache via https.get)', undefined],
    ['Delphi Classic v27 (Indy Library)', 'Mozilla/3.0 (compatible; Indy Library)'],
    [
      'Violin Desktop (Electron)',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) LouvorJA/2.0.1 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36',
    ],
    [
      'Safari iOS/macOS',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    ],
    [
      'Android com modelo Cubot (falso positivo comum)',
      'Dalvik/2.1.0 (Linux; U; Android 14; Cubot X70 Build/TP1A)',
    ],
    ['LouvorJA-Violin', 'LouvorJA-Violin'],
  ])('permite cliente legítimo: %s', async (_label, ua) => {
    const init = ua === undefined ? undefined : { headers: { 'User-Agent': ua } }
    expect((await call('/json_db/config', init)).status).toBe(200)
    expect((await call('/db/catalog-bundle', init)).status).toBe(200)
    expect((await call('/db/bundle', init)).status).toBe(200)
  })

  it('usa sinal de Bot Management da Cloudflare sem bloquear clientes legítimos com Api-Token ou Indy', () => {
    const withCf = (
      ua: string,
      cf: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) => {
      const req = new Request('https://api.test/db/catalog-bundle', {
        headers: { ...(ua ? { 'User-Agent': ua } : {}), ...extraHeaders },
      })
      Object.defineProperty(req, 'cf', { value: cf })
      return req
    }

    expect(
      detectBot(withCf('Mozilla/5.0 Chrome/130', { botManagement: { verifiedBot: true } })),
    ).toBe('verified_bot')
    expect(detectBot(withCf('Mozilla/5.0 Chrome/130', { botManagement: { score: 12 } }))).toBe(
      'bot_score',
    )
    expect(detectBot(withCf('Mozilla/5.0 Chrome/130', { botManagement: { score: 0 } }))).toBeNull()
    expect(
      detectBot(
        withCf('Mozilla/5.0 Chrome/130', { botManagement: { score: 10 } }, { 'Api-Token': 'abc' }),
      ),
    ).toBeNull()
    expect(
      detectBot(withCf('Mozilla/3.0 (compatible; Indy Library)', { botManagement: { score: 5 } })),
    ).toBeNull()
  })
})
