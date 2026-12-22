import { type Context, Hono } from 'hono'
import {
  resolveCatalogVersion,
  serveCatalogJson,
  serveCatalogObject,
  versionedEtag,
} from '../lib/catalog-cache.ts'
import { COMMON_HEADERS, notFound } from '../lib/http.ts'
import { MANIFEST_VARIANT_KEYS, withMediaUrls } from '../lib/media-urls.ts'
import type { App } from '../types.ts'

/** Mesma restrição que o cliente aplica em Path.db — mantém a chave fora do path do bucket. */
const KEY_RE = /^[a-zA-Z0-9_-]+$/
// O violin-app acrescenta a data à URL (e um carimbo único quando o operador
// pede para atualizar), então um dia de cache não segura conteúdo velho: no dia
// seguinte a URL é outra. Os dois domínios servem as mesmas URLs (`current`),
// então o cache em borda por versão atende todos sem voltar ao R2.
const JSON_CACHE = 'public, max-age=86400, stale-while-revalidate=604800'

/**
 * `config` é a pergunta "há banco novo?". O menu de atualizações do violin-app
 * pede essa chave sem a data na URL: com cache em borda ou de 24 h ele repetia
 * a versão que viu primeiro, mesmo depois de ela mudar no servidor.
 */
const VERSION_CACHE = 'private, no-cache'

/**
 * Quem pede capítulo que não existe quase sempre é um script varrendo versões e
 * livros. A resposta mostra a ele o caminho certo; os apps só olham o status.
 */
const BIBLE_BUNDLE_HINT =
  'Para baixar a Bíblia inteira use /db/bible-bundle: um ZIP com todos os capítulos.'

/**
 * Coleções que antes só existiam como rota REST (`/{lang}/collections/online`,
 * `/{lang}/albums/category/{slug}`). Agora saem também como chave do json_db,
 * para o app usar um caminho só. O conteúdo é o mesmo snapshot REST, sem a
 * paginação: a lista inteira, com os endereços de mídia no formato do catálogo.
 */
const REST_BACKED_KEY = /^(pt|es)_(collections_online|doxology_albums|children_albums)$/

function restSnapshotKey(key: string): string | null {
  const match = REST_BACKED_KEY.exec(key)
  if (match === null) return null
  const [, lang, name] = match
  return name === 'collections_online'
    ? `rest/${lang}_collections_online.json`
    : `rest/${lang}_categoryslug_${name?.replace(/_albums$/, '')}_albums.json`
}

/**
 * Chave que não existe numa rota que existe: o formato de sempre ("arquivo não
 * encontrado"), com o caminho para listar as chaves e para a documentação.
 */
function keyNotFound(c: Context<App>, details?: string): Response {
  c.header('Cache-Control', 'no-store')
  return c.json(
    {
      error: 'Arquivo não encontrado!',
      details:
        details ??
        'Chave inexistente. Liste as chaves em /json_db; os formatos estão em /documentation.',
      documentation: new URL('/documentation', c.req.url).toString(),
    },
    404,
  )
}

export const jsonDb = new Hono<App>()

// Sem chave, /json_db devolve o mesmo manifesto de /db/manifest. Precisa vir
// antes da rota com parâmetro.
jsonDb.on(['GET', 'HEAD'], '/json_db', async (c) => {
  const res = await serveCatalogObject(c, MANIFEST_VARIANT_KEYS.current, JSON_CACHE)
  return res ?? notFound(c)
})

jsonDb.on(['GET', 'HEAD'], '/json_db/:key', async (c) => {
  const key = c.req.param('key')
  if (!KEY_RE.test(key)) return keyNotFound(c)

  // Os capítulos da Bíblia não têm mídia e podem sair sem reescrita.
  if (key.startsWith('bible_')) {
    const res = await serveCatalogObject(c, `json_db/${key}.json`, JSON_CACHE)
    if (res) return res
    return keyNotFound(c, BIBLE_BUNDLE_HINT)
  }

  // `config` nunca entra em cache compartilhado para o cliente detectar novas versões na hora.
  if (key === 'config') {
    const object = await c.env.FILES.get('json_db/config.json')
    if (object === null) return keyNotFound(c)
    const version = await resolveCatalogVersion(c.env)
    const headers = new Headers(COMMON_HEADERS)
    headers.set('Content-Type', 'application/json')
    headers.set('Cache-Control', VERSION_CACHE)
    headers.set('ETag', versionedEtag(version, object.httpEtag))
    headers.set('X-Catalog-Version', version)
    headers.set('X-Catalog-Cache', 'BYPASS')
    const body = withMediaUrls(await object.text(), 'current')
    return new Response(c.req.method === 'HEAD' ? null : body, { headers })
  }

  const r2Key = restSnapshotKey(key) ?? `json_db/${key}.json`
  const res = await serveCatalogJson(c, `json_db/${key}`, JSON_CACHE, async () => {
    const object = await c.env.FILES.get(r2Key)
    if (object === null) return null
    return {
      rawEtag: object.httpEtag,
      body: withMediaUrls(await object.text(), 'current'),
    }
  })
  return res ?? keyNotFound(c)
})
