import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fetchAppReleases, parseAppReleases, publishReleaseVersions, releaseUpdates } from '../scripts/lib/app-releases.ts'
import { delphiVersionParams, type GithubRelease } from '../scripts/lib/delphi-version.ts'

const apps = parseAppReleases(JSON.parse(readFileSync(fileURLToPath(new URL('../config/app-releases.json', import.meta.url).href), 'utf8')))
const classic = apps.find(app => app.id === 'classic')!
const flute = apps.find(app => app.id === 'flute')!
const release = (tag_name: string): GithubRelease => ({ tag_name, assets: [
  { name: 'LouvorJA_Instalador27.1.exe', browser_download_url: 'https://example.com/pt.exe' },
  { name: 'LoorJA_Instalador27.1.exe', browser_download_url: 'https://example.com/es.exe' },
] })

test('configura os quatro repositórios e aceita adições; rejeita duplicatas e colisões legadas', () => {
  assert.deepEqual(apps.map(app => app.repository), ['louvorja/desktop', 'louvorja/violin-app', 'Piano-Louvor-JA/app', 'louvorja/flute-app'])
  assert.equal(parseAppReleases({ apps: [...apps, { id: 'new', repository: 'org/new', versionKey: 'new-version' }] }).length, 5)
  assert.throws(() => parseAppReleases({ apps: [...apps, classic] }))
  assert.throws(() => parseAppReleases({ apps: [...apps, { ...classic, id: 'other' }] }))
  assert.throws(() => parseAppReleases({ apps: [{ ...classic, versionKey: 'db_version' }] }))
  assert.throws(() => parseAppReleases({ apps: [{ ...classic, repository: 'https://bad' }] }))
})

test('preserva aliases legados do Classic e versão completa nas chaves novas', () => {
  const latest = release('v27.1.3')
  const legacy = delphiVersionParams(latest, {})
  const changes = releaseUpdates([{ app: classic, release: latest }], {})
  assert.deepEqual(changes, { 'classic_version': '27.1.3', ...legacy })
  assert.equal((changes as Record<string, unknown>).versaoPT, '27.1.0.0')
  assert.equal(releaseUpdates([{ app: flute, release: { tag_name: 'v1.10.2', assets: [] } }], { 'flute_version': '1.9.9' })['flute_version'], '1.10.2')
})

test('não regride, ignora versões iguais, inválidas e pré-lançamentos; não exige instalador para chave nova', () => {
  for (const tag of ['v1.9', 'v1.10.0', 'banana']) {
    assert.deepEqual(releaseUpdates([{ app: flute, release: release(tag) }], { 'flute_version': '1.10' }), {})
  }
  for (const extra of [{ prerelease: true }, { draft: true }]) {
    assert.deepEqual(releaseUpdates([{ app: flute, release: { ...release('v2.0'), ...extra } }], {}), {})
  }
  assert.deepEqual(releaseUpdates([{ app: classic, release: { tag_name: 'v28.0', assets: [] } }], {}), { 'classic_version': '28.0' })
})

test('isola falhas HTTP, rede e payload inválido de outros aplicativos', async () => {
  const request: typeof fetch = async input => {
    const url = String(input)
    if (url.includes('desktop')) return new Response(JSON.stringify(release('v27.1')), { status: 200 })
    if (url.includes('violin')) return new Response('{}', { status: 404 })
    if (url.includes('Piano')) throw new Error('offline')
    return new Response(JSON.stringify({ tag_name: 'v2.0', assets: [null] }))
  }
  const results = await fetchAppReleases(apps, request)
  assert.equal(results.filter(item => item.error).length, 2)
  assert.ok(releaseUpdates(results, {})['classic_version'])
  assert.equal(releaseUpdates(results, {})['flute_version'], undefined)
})

test('publica uma vez sobre o JSON relido, preserva campos e evita regressão concorrente', async () => {
  let current: Record<string, unknown> = { db_version: 185, https_db_version: 190, custom: 'preserve', 'flute_version': '2.1' }
  let writes = 0
  const storage = {
    get: async () => new TextEncoder().encode(JSON.stringify(current)),
    put: async (_key: string, body: string) => { writes++; current = JSON.parse(body) },
  }
  await publishReleaseVersions([{ app: flute, release: release('v2.0') }], storage)
  assert.equal(writes, 0)
  await publishReleaseVersions([{ app: classic, release: release('v27.1') }, { app: flute, error: 'offline' }], storage)
  assert.equal(writes, 1)
  assert.equal(current.custom, 'preserve')
  assert.equal(current.db_version, 185)
  assert.equal(current.https_db_version, 190)
  assert.equal(current['flute_version'], '2.1')
  await assert.rejects(publishReleaseVersions([], { ...storage, get: async () => null }))
})

test('aceita underscore e hífen sem renomear a chave configurada', () => {
  for (const versionKey of ['new_version', 'new-version']) {
    const [app] = parseAppReleases({ apps: [{ id: 'new', repository: 'org/new', versionKey }] })
    assert.equal(app!.versionKey, versionKey)
    assert.deepEqual(releaseUpdates([{ app: app!, release: release('v2.0') }], {}), { [versionKey]: '2.0' })
  }
  for (const versionKey of ['db_version', 'https_db_version', 'pt_version', 'es_version', 'name', '_version', 'new.version']) {
    assert.throws(() => parseAppReleases({ apps: [{ id: 'new', repository: 'org/new', versionKey }] }))
  }
})

test('a configuração atual mantém as quatro chaves com underscore', () => {
  assert.deepEqual(apps.map(app => app.versionKey), ['classic_version', 'violin_version', 'piano_version', 'flute_version'])
})

test('404 publica string vazia sem erro e mantém os outros aplicativos', async () => {
  const violin = apps.find(app => app.id === 'violin')!
  const results = await fetchAppReleases([violin, flute], async input =>
    String(input).includes('violin')
      ? new Response('{}', { status: 404 })
      : new Response(JSON.stringify(release('v2.0.2'))))
  assert.equal(results.some(result => result.error), false)
  assert.equal(results[0]!.noRelease, true)
  for (const current of [{}, { [violin.versionKey]: '1.0' }]) {
    assert.deepEqual(releaseUpdates(results, current), {
      [violin.versionKey]: '', [flute.versionKey]: '2.0.2',
    })
  }
  let saved: Record<string, unknown> = { custom: 'keep', [violin.versionKey]: '1.0' }
  await publishReleaseVersions(results, {
    get: async () => new TextEncoder().encode(JSON.stringify(saved)),
    put: async (_key, body) => { saved = JSON.parse(body) },
  })
  assert.equal(saved[violin.versionKey], '')
  assert.equal(saved.custom, 'keep')
  assert.equal(saved[flute.versionKey], '2.0.2')
})

test('erros de autenticação e servidor preservam valores e continuam sinalizados', async () => {
  for (const status of [401, 403, 429, 500]) {
    const results = await fetchAppReleases([flute], async () => new Response('{}', { status }))
    assert.ok(results[0]!.error)
    assert.equal(results[0]!.noRelease, undefined)
    assert.deepEqual(releaseUpdates(results, { [flute.versionKey]: '2.0' }), {})
  }
})

test('publica notas do Classic por versão e atualiza o texto mesmo sem nova versão', async () => {
  const objects = new Map<string, string>([
    ['meta/params.json', JSON.stringify({ classic_version: '27.0', pt_version: '27.0', es_version: '27.0', custom: 'keep' })],
    ['meta/version_log/v26.10.txt', 'Notas antigas'],
  ])
  const writes: string[] = []
  const storage = {
    get: async (key: string) => objects.has(key) ? new TextEncoder().encode(objects.get(key)) : null,
    put: async (key: string, body: string) => { writes.push(key); objects.set(key, body) },
  }
  const result = { app: classic, release: { ...release('v27.0'), body: 'Notas atuais' } }
  await publishReleaseVersions([result], storage)
  assert.deepEqual(writes, ['meta/version_log/v27.0.txt'])
  assert.equal(objects.get('meta/version_log/v27.0.txt'), 'Notas atuais')
  assert.equal(objects.get('meta/version_log/v26.10.txt'), 'Notas antigas')
  await publishReleaseVersions([result], storage)
  assert.equal(writes.length, 1)
  result.release.body = 'Notas corrigidas'
  await publishReleaseVersions([result], storage)
  assert.equal(objects.get('meta/version_log/v27.0.txt'), 'Notas corrigidas')
  result.release.body = ''
  await publishReleaseVersions([result], storage)
  assert.equal(objects.get('meta/version_log/v27.0.txt'), '')
  objects.set('meta/version_log/v27.0.txt', 'Descrição removida')
  await publishReleaseVersions([{ ...result, release: { ...result.release, body: null } }], storage)
  assert.equal(objects.get('meta/version_log/v27.0.txt'), '')
  assert.equal(JSON.parse(objects.get('meta/params.json')!).custom, 'keep')
})

test('não mistura notas de outros apps, repositórios ou tags com as do Classic', async () => {
  const writes: string[] = []
  const storage = {
    get: async () => new TextEncoder().encode('{}'),
    put: async (key: string) => { writes.push(key) },
  }
  const notes = { ...release('v27.0'), body: 'Notas' }
  await publishReleaseVersions([
    { app: flute, release: notes },
    { app: { ...classic, repository: 'other/desktop' }, release: notes },
    { app: classic, release: { ...notes, tag_name: 'v27.0.1' } },
    { app: classic, release: { ...notes, draft: true } },
    { app: classic, release: { ...notes, prerelease: true } },
    { app: classic, release: { ...notes, body: undefined } },
    { app: classic, error: 'GitHub respondeu 403' },
  ], storage)
  assert.ok(writes.every(key => key === 'meta/params.json'))
})
