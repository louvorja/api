import type { Context } from 'hono'
import type { App, Bindings } from '../types.ts'
import { COMMON_HEADERS } from './http.ts'
import { mimeOf } from './mime.ts'
import { serveObject } from './r2.ts'

/**
 * Cache em borda por versão do catálogo.
 *
 * O catálogo muda por publicação (ingestão/CMS), mas clientes e robôs batem nas
 * mesmas chaves com query strings diferentes (`?2026-12-22`, `?_=<ts>`, etc.).
 * Chavear o `caches.default` pela versão atual do catálogo colapsa todas essas
 * variações na mesma entrada em borda (sem voltar ao R2) e invalida tudo
 * atomicamente quando uma versão nova é publicada — sem redeploy nem expurgo.
 *
 * Objetos grandes (> 5 MiB, como `/db/bundle` de ~30 MB e `/db/bible-bundle` de
 * ~15 MB) não passam por `body.tee()` para nunca pressionar os 128 MB do isolate
 * com clientes lentos; eles saem em stream direto com `Cache-Control: public`,
 * deixando o Workers Caching nativo (fora do isolate) cuidar do cache e do Range.
 */
const VERSION_TTL_MS = 60_000
const MAX_EDGE_CACHE_BYTES = 5 * 1024 * 1024
const INTERNAL_CACHE_CONTROL = 'public, max-age=31536000'
const IMMUTABLE_CLIENT_CACHE = 'public, max-age=31536000, immutable'

interface VersionMemo {
  version: string
  expiresAt: number
}

let versionMemo: VersionMemo | null = null
let inflightVersion: Promise<string> | null = null

/** Reinicia o cache em memória da versão (uso exclusivo em testes). */
export function resetCatalogVersionCache(): void {
  versionMemo = null
  inflightVersion = null
}

function parseVersionToken(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return String(value)
  if (typeof value === 'string' && /^[a-zA-Z0-9._-]+$/.test(value.trim())) return value.trim()
  return null
}

function formatCatalogVersion(config: Record<string, unknown> | null): string | null {
  if (!config) return null
  const versionNumber = parseVersionToken(config.version_number)
  const sourceVersion = parseVersionToken(config.version)
  if (versionNumber && sourceVersion && versionNumber !== sourceVersion) {
    return `${versionNumber}-${sourceVersion}`
  }
  return versionNumber ?? sourceVersion
}

/**
 * Descobre a versão atual do catálogo no R2 (`json_db/config.json`, com
 * fallback para `meta/params.json`), memoizada por 60 s no isolate.
 */
export async function resolveCatalogVersion(env: Bindings, now = Date.now()): Promise<string> {
  if (versionMemo !== null && now < versionMemo.expiresAt) return versionMemo.version
  if (inflightVersion !== null) return inflightVersion

  inflightVersion = (async () => {
    try {
      const configObj = await env.FILES.get('json_db/config.json')
      const config = configObj ? await configObj.json<Record<string, unknown>>() : null
      let version = formatCatalogVersion(config)
      if (!version) {
        const paramsObj = await env.FILES.get('meta/params.json')
        const params = paramsObj ? await paramsObj.json<Record<string, unknown>>() : null
        version =
          parseVersionToken(params?.https_db_version) ?? parseVersionToken(params?.db_version)
      }
      const resolved = version ?? '0'
      versionMemo = { version: resolved, expiresAt: now + VERSION_TTL_MS }
      return resolved
    } catch {
      versionMemo = { version: '0', expiresAt: now + VERSION_TTL_MS }
      return '0'
    } finally {
      inflightVersion = null
    }
  })()

  return inflightVersion
}

/** ETag que embute a versão do catálogo + hash do objeto no R2. */
export function versionedEtag(catalogVersion: string, rawEtag: string): string {
  const clean = rawEtag
    .replace(/^W\//i, '')
    .replace(/^"+|"+$/g, '')
    .replace(/"/g, '')
  return `"v${catalogVersion}-${clean}"`
}

/** Confere `If-None-Match` (incluindo listas separadas por vírgula e `*`). */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false
  const trimmed = ifNoneMatch.trim()
  if (trimmed === '*') return true
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, '')
  const target = normalize(etag)
  return trimmed.split(',').some((candidate) => normalize(candidate) === target)
}

/**
 * Se o cliente fixou `?v=<versão>` igual à versão atual do catálogo, a URL
 * pode ser cacheada como imutável. Sem `?v=` ou com versão antiga, devolve o
 * `Cache-Control` padrão da rota.
 */
export function clientCacheControl(
  request: Request,
  catalogVersion: string,
  defaultCacheControl: string,
): string {
  const requested = new URL(request.url).searchParams.get('v')?.trim()
  if (requested && requested === catalogVersion) return IMMUTABLE_CLIENT_CACHE
  return defaultCacheControl
}

function disposition(key: string): string {
  const name = key.slice(key.lastIndexOf('/') + 1)
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function defaultCache(): Cache | null {
  try {
    return (caches as unknown as { default?: Cache }).default ?? null
  } catch {
    return null
  }
}

/**
 * Usa a própria origem da requisição (domínio da zona na Cloudflare): o
 * `caches.default` só persiste chaves pertencentes à zona ativa.
 */
function cacheRequestFor(request: Request, catalogVersion: string, cacheKey: string): Request {
  const origin = new URL(request.url).origin
  const normalized = cacheKey.replace(/^\/+/, '')
  return new Request(
    `${origin}/__catalog_cache/v/${encodeURIComponent(catalogVersion)}/${normalized}`,
    {
      method: 'GET',
    },
  )
}

function scheduleCachePut(c: Context<App>, cache: Cache, key: Request, response: Response): void {
  const putPromise = cache.put(key, response).catch(() => {
    // Falha no Cache API nunca derruba uma resposta válida.
  })
  try {
    c.executionCtx.waitUntil(putPromise)
  } catch {
    // Em chamadas sem ExecutionContext, apenas dispara.
  }
}

function applyClientHeaders(
  sourceHeaders: Headers,
  cacheControl: string,
  catalogVersion: string,
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS',
): Headers {
  const headers = new Headers(COMMON_HEADERS)
  for (const [k, v] of sourceHeaders.entries()) {
    if (k.toLowerCase() === 'cache-control') continue
    headers.set(k, v)
  }
  headers.set('Cache-Control', cacheControl)
  headers.set('X-Catalog-Version', catalogVersion)
  headers.set('X-Catalog-Cache', cacheStatus)
  return headers
}

function hasDirectConditionals(request: Request): boolean {
  const h = request.headers
  return (
    h.has('range') ||
    h.has('if-match') ||
    h.has('if-unmodified-since') ||
    h.has('if-modified-since')
  )
}

/**
 * Serve um objeto estático de catálogo (`/json_db`, `/json_db/bible_*`,
 * `/db/manifest`, `/db/catalog-bundle`, `/db/bundle`, `/db/bible-bundle`) com
 * cache em borda chaveado pela versão do catálogo.
 */
export async function serveCatalogObject(
  c: Context<App>,
  r2Key: string,
  defaultCacheControl: string,
): Promise<Response | null> {
  const request = c.req.raw
  const version = await resolveCatalogVersion(c.env)
  const cacheControl = clientCacheControl(request, version, defaultCacheControl)

  // Range e pré-condições de data/If-Match seguem a semântica completa da RFC 9110.
  if (hasDirectConditionals(request)) {
    const res = await serveObject(c.env.FILES, r2Key, request, cacheControl)
    if (!res) return null
    const headers = new Headers(res.headers)
    headers.set('X-Catalog-Version', version)
    headers.set('X-Catalog-Cache', 'BYPASS')
    return new Response(res.body, { status: res.status, headers })
  }

  const cache = defaultCache()
  const cacheKey = cacheRequestFor(request, version, r2Key)
  const isHead = request.method === 'HEAD'

  if (cache) {
    try {
      const cached = await cache.match(cacheKey)
      if (cached) {
        const etag = cached.headers.get('etag')
        const headers = applyClientHeaders(cached.headers, cacheControl, version, 'HIT')
        if (etag && etagMatches(request.headers.get('if-none-match'), etag)) {
          await cached.body?.cancel().catch(() => {})
          return new Response(null, { status: 304, headers })
        }
        if (isHead) {
          await cached.body?.cancel().catch(() => {})
          return new Response(null, { status: 200, headers })
        }
        return new Response(cached.body, { status: 200, headers })
      }
    } catch {
      // Cache indisponível: segue para o R2.
    }
  }

  if (isHead) {
    const head = await c.env.FILES.head(r2Key)
    if (head === null) return null
    const etag = versionedEtag(version, head.httpEtag)
    const headers = new Headers(COMMON_HEADERS)
    head.writeHttpMetadata(headers)
    if (!headers.has('content-type')) headers.set('Content-Type', mimeOf(r2Key))
    headers.set('Content-Length', String(head.size))
    headers.set('ETag', etag)
    headers.set('Last-Modified', head.uploaded.toUTCString())
    headers.set('Cache-Control', cacheControl)
    headers.set('Accept-Ranges', 'bytes')
    headers.set('Content-Disposition', disposition(r2Key))
    headers.set('X-Catalog-Version', version)
    headers.set('X-Catalog-Cache', 'MISS')
    if (etagMatches(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers })
    }
    return new Response(null, { status: 200, headers })
  }

  const object = await c.env.FILES.get(r2Key)
  if (object === null) return null

  const etag = versionedEtag(version, object.httpEtag)
  const baseHeaders = new Headers(COMMON_HEADERS)
  object.writeHttpMetadata(baseHeaders)
  if (!baseHeaders.has('content-type')) baseHeaders.set('Content-Type', mimeOf(r2Key))
  baseHeaders.set('Content-Length', String(object.size))
  baseHeaders.set('ETag', etag)
  baseHeaders.set('Last-Modified', object.uploaded.toUTCString())
  baseHeaders.set('Accept-Ranges', 'bytes')
  baseHeaders.set('Content-Disposition', disposition(r2Key))
  baseHeaders.set('X-Catalog-Version', version)

  if (cache && object.size <= MAX_EDGE_CACHE_BYTES) {
    const [clientStream, cacheStream] = object.body.tee()
    const cacheHeaders = new Headers(baseHeaders)
    cacheHeaders.set('Cache-Control', INTERNAL_CACHE_CONTROL)
    scheduleCachePut(
      c,
      cache,
      cacheKey,
      new Response(cacheStream, { status: 200, headers: cacheHeaders }),
    )

    const headers = applyClientHeaders(baseHeaders, cacheControl, version, 'MISS')
    if (etagMatches(request.headers.get('if-none-match'), etag)) {
      await clientStream.cancel().catch(() => {})
      return new Response(null, { status: 304, headers })
    }
    return new Response(clientStream, { status: 200, headers })
  }

  const cacheStatus = object.size > MAX_EDGE_CACHE_BYTES ? 'BYPASS' : 'MISS'
  const headers = applyClientHeaders(baseHeaders, cacheControl, version, cacheStatus)
  if (etagMatches(request.headers.get('if-none-match'), etag)) {
    await object.body.cancel().catch(() => {})
    return new Response(null, { status: 304, headers })
  }
  return new Response(object.body, { status: 200, headers })
}

/**
 * Serve uma resposta JSON derivada de uma tabela do catálogo (com URLs de mídia
 * reescritas ou envelope paginado de `/db/:key`), cacheada em borda por versão
 * do catálogo.
 */
export async function serveCatalogJson(
  c: Context<App>,
  cacheKeySuffix: string,
  defaultCacheControl: string,
  produce: () => Promise<{ body: string; rawEtag: string } | null>,
): Promise<Response | null> {
  const request = c.req.raw
  const version = await resolveCatalogVersion(c.env)
  const cacheControl = clientCacheControl(request, version, defaultCacheControl)
  const cache = defaultCache()
  const cacheKey = cacheRequestFor(request, version, cacheKeySuffix)
  const isHead = request.method === 'HEAD'

  if (cache) {
    try {
      const cached = await cache.match(cacheKey)
      if (cached) {
        const etag = cached.headers.get('etag')
        const headers = applyClientHeaders(cached.headers, cacheControl, version, 'HIT')
        if (etag && etagMatches(request.headers.get('if-none-match'), etag)) {
          await cached.body?.cancel().catch(() => {})
          return new Response(null, { status: 304, headers })
        }
        if (isHead) {
          await cached.body?.cancel().catch(() => {})
          return new Response(null, { status: 200, headers })
        }
        return new Response(cached.body, { status: 200, headers })
      }
    } catch {
      // Cache indisponível: recalcula a partir do R2.
    }
  }

  const built = await produce()
  if (built === null) return null

  const etag = versionedEtag(version, built.rawEtag)
  const baseHeaders = new Headers(COMMON_HEADERS)
  baseHeaders.set('Content-Type', 'application/json')
  baseHeaders.set('ETag', etag)
  baseHeaders.set('X-Catalog-Version', version)

  if (cache) {
    const cacheHeaders = new Headers(baseHeaders)
    cacheHeaders.set('Cache-Control', INTERNAL_CACHE_CONTROL)
    scheduleCachePut(
      c,
      cache,
      cacheKey,
      new Response(built.body, { status: 200, headers: cacheHeaders }),
    )
  }

  const headers = applyClientHeaders(baseHeaders, cacheControl, version, 'MISS')
  if (etagMatches(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(isHead ? null : built.body, { status: 200, headers })
}
