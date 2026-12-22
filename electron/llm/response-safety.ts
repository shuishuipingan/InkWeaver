import type { ModelProfile } from '../../src/shared/ipc-channels'
import { connectionFailureCode } from '../../src/shared/connection-failure'

export const SHOWN_BODY_LIMIT = 2_000
export const CLOUD_CONNECTION_TEST_TIMEOUT_MS = 30_000
export const LOCAL_CONNECTION_TEST_TIMEOUT_MS = 120_000
export const CLOUD_GENERATE_TIMEOUT_MS = 120_000
const KEY_MASK = '***'
const KEY_SHAPES = /sk-[\w-]{20,}|AIza[\w-]{30,}/gu
const SHORTEST_SECRET = 4
const SECRET_PARAMETER = /key|token|secret|sig|auth|pass|pwd/iu

type Credentials = Partial<Pick<ModelProfile, 'apiKey' | 'baseUrl'>>
type Range = readonly [start: number, end: number]

export function isLocalEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false
  const trimmed = baseUrl.trim()
  if (!URL.canParse(trimmed)) return false
  const host = new URL(trimmed).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host === 'host.docker.internal') return true
  if (host.endsWith('.local')) return true
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true
  const m = /^172\.(\d+)\./.exec(host)
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31)
}

export function truncateErrorBody(body: string, limit = SHOWN_BODY_LIMIT): string {
  const text = body.trim()
  if (text.length <= limit) return text
  const cut = limit - 1
  const end = /[\uD800-\uDBFF]/u.test(text[cut - 1] ?? '') ? cut - 1 : cut
  return `${text.slice(0, end)}…`
}

function* shapeRanges(text: string): Generator<Range> {
  for (const match of text.matchAll(KEY_SHAPES)) {
    if (!match[0].startsWith('sk-') || /\d/u.test(match[0])) {
      yield [match.index, match.index + match[0].length]
    }
  }
}

function* literalRanges(text: string, literal: string): Generator<Range> {
  for (let at = text.indexOf(literal); at >= 0; at = text.indexOf(literal, at + 1)) {
    yield [at, at + literal.length]
  }
}

function configuredSecrets(credentials: Credentials | null | undefined): string[] {
  const apiKey = typeof credentials?.apiKey === 'string' ? credentials.apiKey : ''
  const baseUrl = typeof credentials?.baseUrl === 'string' ? credentials.baseUrl : ''
  const endpoint = URL.canParse(baseUrl.trim()) ? new URL(baseUrl.trim()) : null
  if (!endpoint) return [apiKey]
  const params = [...endpoint.searchParams]
    .filter(([name]) => SECRET_PARAMETER.test(name))
    .map(([, value]) => value)
    .filter(value => value.trim().length >= SHORTEST_SECRET)
  return [apiKey, endpoint.password, ...params]
}

function inUrlPath(key: string): string {
  const url = new URL('http://host')
  url.pathname = key
  return url.pathname.slice(1)
}

function secretForms(secret: string): string[] {
  const key = secret.trim()
  if (!key) return []
  const escaped = JSON.stringify(key).slice(1, -1)
  const inQuery = new URLSearchParams({ key }).toString().slice('key='.length)
  return [...new Set([key, escaped, escaped.replaceAll('/', '\\/'), inUrlPath(key), encodeURIComponent(key), inQuery])].filter(Boolean)
}

function* earliestFirst(streams: Iterator<Range>[]): Generator<Range> {
  const heads = streams.map(stream => stream.next())
  for (;;) {
    let first = -1
    heads.forEach((head, index) => {
      if (!head.done && (first < 0 || head.value[0] < (heads[first].value as Range)[0])) first = index
    })
    if (first < 0) return
    yield heads[first].value as Range
    heads[first] = streams[first].next()
  }
}

export function withoutKeys(text: string, model: Credentials | null | undefined): string {
  const streams = [shapeRanges(text), ...configuredSecrets(model).flatMap(secretForms).map(form => literalRanges(text, form))]
  const ranges = earliestFirst(streams)
  let out = ''
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start >= cursor) out += `${text.slice(cursor, start)}${KEY_MASK}`
    cursor = Math.max(cursor, end)
  }
  return out + text.slice(cursor)
}

function extractErrorDetail(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (!value) return null
  if (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0) return null
  return JSON.stringify(value)
}

export function sanitizeProviderBody(body: string, model: Credentials | null | undefined): string {
  return truncateErrorBody(withoutKeys(body, model))
}

export function formatProviderHttpError(
  label: string,
  status: number,
  body: string,
  model: Credentials | null | undefined,
): string {
  if (status === 401 || status === 403) {
    const detail = sanitizeProviderBody(body, model)
    return `${label} (${status}): API Key 被拒绝或无权限，请检查「设置 → AI 模型」。${detail ? `服务返回：${detail}` : ''}`
  }
  return `${label} (${status}): ${sanitizeProviderBody(body, model)}`
}

export function shouldRetryWithMaxCompletionTokens(status: number, body: string): boolean {
  if (status !== 400) return false
  return /max_tokens/i.test(body) && /max_completion_tokens/i.test(body)
}

export function parseJsonReply(
  rawText: string,
  status: number,
  model: Credentials | null | undefined,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { ok: false, error: `服务返回空响应 (${status})` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    const looksHtml = /^<(!doctype|html)\b/i.test(trimmed) || /<body\b/i.test(trimmed)
    const hint = looksHtml ? '服务返回了网页而不是接口数据，请检查 Base URL 是否正确' : '服务返回的不是合法 JSON'
    return { ok: false, error: `${hint} (${status}): ${sanitizeProviderBody(trimmed, model)}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `服务返回格式异常 (${status}): ${sanitizeProviderBody(trimmed, model)}` }
  }
  const record = parsed as Record<string, unknown>
  const errorDetail = extractErrorDetail(record.error)
  if (errorDetail !== null) {
    const shown = trimmed.length > SHOWN_BODY_LIMIT ? sanitizeProviderBody(errorDetail, model) : sanitizeProviderBody(trimmed, model)
    return { ok: false, error: `服务返回错误 (${status}): ${shown}` }
  }
  return { ok: true, data: record }
}

export function describeConnectionFailure(error: unknown, model: Credentials | null | undefined): string {
  if (error && typeof error === 'object' && 'name' in error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return isLocalEndpoint(model?.baseUrl)
      ? '连接本机模型超时，请确认本机服务正在运行并已加载模型。'
      : '连接模型服务超时，请检查网络、代理或服务地址。'
  }
  const code = connectionFailureCode(error)
  switch (code) {
    case 'CONNECTION_REFUSED':
      return '无法连接到模型服务（连接被拒绝），请检查服务是否启动、端口与 Base URL 是否正确。'
    case 'CONNECTION_HOST_NOT_FOUND':
      return '找不到模型服务主机名，请检查 Base URL 拼写或网络连接。'
    case 'CONNECTION_TIMED_OUT':
      return '连接模型服务超时，请检查网络或代理设置。'
    case 'CONNECTION_INTERRUPTED':
      return '与模型服务的连接中途断开，请检查网络稳定性后重试。'
    case 'CONNECTION_CERTIFICATE_INVALID':
      return '模型服务 HTTPS 证书校验失败，请检查系统时间、代理或服务证书。'
    case 'CONNECTION_REDIRECTED':
      return '模型服务地址发生非预期重定向，请检查 Base URL 是否指向正确接口。'
    default:
      return withoutKeys(String(error), model)
  }
}

export async function readProviderJsonReply(
  res: Response,
  model: Credentials | null | undefined,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  if (typeof res.text === 'function') {
    return parseJsonReply(await res.text(), res.status, model)
  }
  const data: unknown = await res.json()
  return parseJsonReply(JSON.stringify(data), res.status, model)
}
