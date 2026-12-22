import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import { resetCatalogVersionCache } from '../src/lib/catalog-cache.ts'

const call = async (path: string, init?: RequestInit) => {
  const ctx = createExecutionContext()
  const res = await worker.fetch(new Request(`https://api.test${path}`, init), env, ctx)
  await waitOnExecutionContext(ctx)
  return res
}

beforeEach(async () => {
  resetCatalogVersionCache()
  await env.FILES.put(
    'json_db/config.json',
    JSON.stringify({ version_number: 188, version: 1795531186 }),
  )
  await env.FILES.put(
    'json_db/pt_musics.json',
    JSON.stringify([{ id_music: 1, name: 'Hino 1', url_music: '/musics/pt/h1.opus' }]),
  )
  await env.FILES.put('meta/catalog-bundle-files.zip', new Uint8Array([80, 75, 3, 4, 1]))
  await env.FILES.put('meta/bundle-files.zip', new Uint8Array([80, 75, 3, 4, 2]))
  await env.FILES.put('meta/bible-bundle.zip', new Uint8Array([80, 75, 3, 4, 3]))
  await env.FILES.put(
    'meta/manifest-files.json',
    JSON.stringify([{ table: 'pt_musics', hash: 'a' }]),
  )
})

describe('cache por versão do catálogo', () => {
  it('reaproveita o cache em borda entre query strings diferentes sem voltar ao R2', async () => {
    const first = await call('/json_db/pt_musics?20261222')
    expect(first.status).toBe(200)
    expect(first.headers.get('x-catalog-version')).toBe('188-1795531186')
    expect(first.headers.get('x-catalog-cache')).toBe('MISS')
    expect(first.headers.get('cache-control')).toBe(
      'public, max-age=86400, stale-while-revalidate=604800',
    )
    const etag = first.headers.get('etag')
    expect(etag).toMatch(/^"v188-1795531186-/)
    expect(await first.json()).toEqual([
      { id_music: 1, name: 'Hino 1', url_music: 'https://files.louvorja.com.br/musics/pt/h1.opus' },
    ])

    const getSpy = vi.spyOn(env.FILES, 'get')
    try {
      const second = await call('/json_db/pt_musics?_=999999&utm_source=test')
      expect(second.status).toBe(200)
      expect(second.headers.get('x-catalog-cache')).toBe('HIT')
      expect(second.headers.get('x-catalog-version')).toBe('188-1795531186')
      expect(second.headers.get('etag')).toBe(etag)
      expect(await second.json()).toEqual([
        {
          id_music: 1,
          name: 'Hino 1',
          url_music: 'https://files.louvorja.com.br/musics/pt/h1.opus',
        },
      ])
      expect(getSpy).not.toHaveBeenCalled()
    } finally {
      getSpy.mockRestore()
    }
  })

  it('mantém /json_db/config sempre private, no-cache (BYPASS) para detectar atualizações', async () => {
    const res = await call('/json_db/config')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-cache')
    expect(res.headers.get('x-catalog-version')).toBe('188-1795531186')
    expect(res.headers.get('x-catalog-cache')).toBe('BYPASS')
    expect(await res.json()).toEqual({ version_number: 188, version: 1795531186 })
  })

  it('devolve 304 Not Modified quando If-None-Match bate com o ETag versionado em /db/catalog-bundle', async () => {
    const first = await call('/db/catalog-bundle')
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe(
      'public, max-age=3600, stale-while-revalidate=86400',
    )
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    await first.arrayBuffer()

    const second = await call('/db/catalog-bundle', {
      headers: { 'If-None-Match': etag as string },
    })
    expect(second.status).toBe(304)
    expect(second.headers.get('x-catalog-cache')).toBe('HIT')
    expect(second.headers.get('etag')).toBe(etag)
    expect(await second.text()).toBe('')
  })

  it('marca resposta como imutável quando ?v= corresponde à versão atual do catálogo', async () => {
    const pinned = await call('/db/catalog-bundle?v=188-1795531186')
    expect(pinned.status).toBe(200)
    expect(pinned.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    await pinned.arrayBuffer()

    const staleParam = await call('/db/catalog-bundle?v=187-1700000000')
    expect(staleParam.status).toBe(200)
    expect(staleParam.headers.get('cache-control')).toBe(
      'public, max-age=3600, stale-while-revalidate=86400',
    )
    await staleParam.arrayBuffer()
  })

  it('invalida o cache automaticamente quando a versão do catálogo muda no R2', async () => {
    const v1 = await call('/json_db/pt_musics')
    expect(v1.status).toBe(200)
    expect(v1.headers.get('x-catalog-version')).toBe('188-1795531186')
    expect(await v1.json()).toHaveLength(1)

    await env.FILES.put(
      'json_db/config.json',
      JSON.stringify({ version_number: 189, version: 1796000000 }),
    )
    await env.FILES.put(
      'json_db/pt_musics.json',
      JSON.stringify([{ id_music: 1 }, { id_music: 2 }]),
    )
    resetCatalogVersionCache()

    const v2 = await call('/json_db/pt_musics')
    expect(v2.status).toBe(200)
    expect(v2.headers.get('x-catalog-version')).toBe('189-1796000000')
    expect(v2.headers.get('x-catalog-cache')).toBe('MISS')
    expect(await v2.json()).toHaveLength(2)

    const v2Hit = await call('/json_db/pt_musics')
    expect(v2Hit.headers.get('x-catalog-cache')).toBe('HIT')
    expect(await v2Hit.json()).toHaveLength(2)
  })

  it('separa páginas diferentes em /db/:key no cache versionado e aceita HEAD sem corpo', async () => {
    await env.FILES.put('json_db/pt_list.json', JSON.stringify([{ id: 1 }, { id: 2 }, { id: 3 }]))
    const p1 = await call('/db/pt_list?page=1&per_page=2')
    expect(p1.status).toBe(200)
    expect(p1.headers.get('x-catalog-cache')).toBe('MISS')
    expect(((await p1.json()) as { data: unknown[] }).data).toEqual([{ id: 1 }, { id: 2 }])

    const p2 = await call('/db/pt_list?page=2&per_page=2')
    expect(p2.status).toBe(200)
    expect(p2.headers.get('x-catalog-cache')).toBe('MISS')
    expect(((await p2.json()) as { data: unknown[] }).data).toEqual([{ id: 3 }])

    const p1Again = await call('/db/pt_list?page=1&per_page=2&ignored=1')
    expect(p1Again.headers.get('x-catalog-cache')).toBe('HIT')
    expect(((await p1Again.json()) as { data: unknown[] }).data).toEqual([{ id: 1 }, { id: 2 }])

    const head = await call('/db/catalog-bundle', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('x-catalog-version')).toBe('188-1795531186')
    expect(await head.text()).toBe('')
  })

  it('nunca coloca 404 no cache versionado', async () => {
    const missing = await call('/json_db/tabela_futura')
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cache-control')).toBe('no-store')

    await env.FILES.put('json_db/tabela_futura.json', JSON.stringify({ ok: true }))
    const found = await call('/json_db/tabela_futura')
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual({ ok: true })
  })
})
