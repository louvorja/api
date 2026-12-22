import type { Context, MiddlewareHandler } from 'hono'
import type { App } from '../types.ts'
import { isPrivatePath } from './http.ts'

/**
 * Rotas que continuam acessíveis sem filtro de User-Agent:
 * `/` devolve só o índice curto de endpoints e versão (usado por monitores de
 * disponibilidade), `/robots.txt` declara o bloqueio, `/health` e `/version`
 * atendem sondas, e as rotas privadas (`/auth`, `/admin`, `/tasks`) exigem JWT.
 */
const EXEMPT_PATHS = new Set(['/', '/robots.txt', '/health', '/version'])

/**
 * Monitores legítimos de disponibilidade (Better Stack / Better Uptime,
 * UptimeRobot, Pingdom, StatusCake e Cloudflare Health Checks). Avaliados antes
 * de `BOT_UA_RE` e de `cf.botManagement` para nunca gerar incidente falso.
 */
const UPTIME_MONITOR_UA_RE =
  /\b(?:better\s*stack|better\s*uptime|betterstack\.com\/docs\/uptime|uptimerobot|pingdom|statuscake|cloudflare[- ]healthchecks?|cloudflare\s+health\s+checks?)\b/i

/**
 * Assinaturas de crawlers, scrapers de IA, bots de SEO, prévia de links e
 * scanners automáticos que varrem `/db/catalog-bundle`, `/db/bundle`,
 * `/json_db/*` e `/file/*` sem serem clientes do LouvorJA.
 *
 * Clientes legítimos que NUNCA podem casar aqui:
 * - User-Agent ausente/vazio (Electron `jsonCache.js` via `https.get`)
 * - `Mozilla/3.0 (compatible; Indy Library)` (LouvorJA Classic Delphi v27+)
 * - Navegadores reais (Chrome, Safari, Firefox, Edge, Electron, WebView)
 * - `LouvorJA-Violin`, `Dart/...`, `okhttp/...`, `CFNetwork/...`, `Dalvik/...`
 */
const BOT_UA_RE =
  /\b(?:googlebot|bingbot|baiduspider|yandex(?:bot|images|video|metrika)?|duckduckbot|slurp|sogou|exabot|ahrefsbot|semrushbot|mj12bot|dotbot|blexbot|petalbot|dataforseobot|seznambot|applebot|bytespider|amazonbot|barkrowler|megaindex|screaming\s*frog|siteauditbot|rogerbot|turnitinbot|archive\.org_bot|ia_archiver|gptbot|chatgpt-user|oai-searchbot|claudebot|claude-web|anthropic-ai|ccbot|perplexitybot|meta-externalagent|meta-externalfetcher|facebookbot|diffbot|cohere-ai|youbot|timpibot|img2dataset|google-extended|omgili|facebookexternalhit|twitterbot|linkedinbot|telegrambot|discordbot|slackbot|pinterestbot|whatsapp|scrapy|headlesschrome|phantomjs|puppeteer|playwright|selenium|zgrab|masscan|nikto|sqlmap|nuclei|wpscan|censys|shodan|netcraft|httrack|wget|python-urllib|go-http-client|bot|crawler|spider|scraper)\b/i

/** Clientes conhecidos cujo tráfego legítimo pode receber score baixo do WAF. */
const TRUSTED_CLIENT_UA_RE = /\b(?:indy library|louvorja)\b/i

/** Pontuação abaixo da qual o Cloudflare Bot Management classifica como robô. */
const BOT_SCORE_THRESHOLD = 30

interface BotManagementInfo {
  verifiedBot?: boolean
  score?: number
}

type RequestWithCf = Request & {
  cf?: {
    botManagement?: BotManagementInfo
  }
}

export type BotBlockReason = 'user_agent' | 'verified_bot' | 'bot_score'

/**
 * Decide se a requisição vem de um robô a bloquear. Devolve o motivo para
 * observabilidade ou `null` quando a requisição é permitida.
 */
export function detectBot(request: Request): BotBlockReason | null {
  if (request.method === 'OPTIONS') return null

  const ua = request.headers.get('user-agent') ?? ''
  if (ua !== '' && UPTIME_MONITOR_UA_RE.test(ua)) return null
  if (ua !== '' && BOT_UA_RE.test(ua)) return 'user_agent'

  const bm = (request as RequestWithCf).cf?.botManagement
  if (!bm) return null
  if (bm.verifiedBot === true) return 'verified_bot'

  // score === 0 significa "não computado" (planos sem Bot Management completo).
  if (typeof bm.score === 'number' && bm.score > 0 && bm.score < BOT_SCORE_THRESHOLD) {
    const hasToken = (request.headers.get('api-token') ?? '').trim() !== ''
    if (!hasToken && !TRUSTED_CLIENT_UA_RE.test(ua)) return 'bot_score'
  }

  return null
}

function forbidden(c: Context<App>, reason: BotBlockReason): Response {
  c.header('Cache-Control', 'no-store')
  c.header('X-Bot-Blocked', reason)
  return c.json({ error: 'Acesso não permitido' }, 403)
}

/** Middleware que barra crawlers e scrapers antes do rate limiter, do cache e do R2. */
export const botGuard: MiddlewareHandler<App> = async (c, next) => {
  const path = c.req.path
  if (EXEMPT_PATHS.has(path) || isPrivatePath(path)) return next()
  const reason = detectBot(c.req.raw)
  if (reason !== null) return forbidden(c, reason)
  return next()
}
