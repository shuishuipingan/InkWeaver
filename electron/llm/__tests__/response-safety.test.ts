import { describe, expect, it } from 'vitest'
import {
  SHOWN_BODY_LIMIT,
  describeConnectionFailure,
  formatProviderHttpError,
  isLocalEndpoint,
  parseJsonReply,
  shouldRetryWithMaxCompletionTokens,
  truncateErrorBody,
  withoutKeys,
} from '../response-safety'

describe('response-safety', () => {
  it('detects local endpoints accurately', () => {
    expect(isLocalEndpoint('http://localhost:11434/v1')).toBe(true)
    expect(isLocalEndpoint('http://127.0.0.1:1234')).toBe(true)
    expect(isLocalEndpoint('http://[::1]:8080')).toBe(true)
    expect(isLocalEndpoint('http://192.168.1.20:11434')).toBe(true)
    expect(isLocalEndpoint('https://api.openai.com/v1')).toBe(false)
    expect(isLocalEndpoint('https://api.deepseek.com')).toBe(false)
  })

  it('masks configured API keys and key-like tokens', () => {
    const secret = 'sk-test1234567890abcdef123456'
    const out = withoutKeys(`invalid key ${secret} and AIzaSyA123456789012345678901234567890`, { apiKey: secret })
    expect(out).not.toContain(secret)
    expect(out).not.toContain('AIzaSy')
    expect(out).toContain('***')
  })

  it('truncates oversized provider error bodies to SHOWN_BODY_LIMIT', () => {
    const big = 'x'.repeat(SHOWN_BODY_LIMIT + 500)
    const out = truncateErrorBody(big)
    expect(out.length).toBeLessThanOrEqual(SHOWN_BODY_LIMIT)
    expect(out.endsWith('…')).toBe(true)
  })

  it('flags HTML login pages and error envelopes returned with HTTP 200', () => {
    const html = parseJsonReply('<!DOCTYPE html><html><body>Login</body></html>', 200, {})
    expect(html.ok).toBe(false)
    if (!html.ok) expect(html.error).toContain('网页')

    const env = parseJsonReply(JSON.stringify({ error: { message: 'quota exceeded' } }), 200, {})
    expect(env.ok).toBe(false)
    if (!env.ok) expect(env.error).toContain('quota exceeded')

    const ok = parseJsonReply(JSON.stringify({ choices: [] }), 200, {})
    expect(ok.ok).toBe(true)
  })

  it('detects max_tokens -> max_completion_tokens retryable HTTP 400 errors', () => {
    expect(shouldRetryWithMaxCompletionTokens(400, "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.")).toBe(true)
    expect(shouldRetryWithMaxCompletionTokens(401, 'max_tokens max_completion_tokens')).toBe(false)
  })

  it('formats 401/403 as clear API key errors without leaking the key', () => {
    const msg = formatProviderHttpError('API 调用失败', 401, 'bad key sk-secret99999999999999999', { apiKey: 'sk-secret99999999999999999' })
    expect(msg).toContain('API Key')
    expect(msg).not.toContain('sk-secret')
  })

  it('describes network failures and timeouts clearly', () => {
    expect(describeConnectionFailure({ cause: { code: 'ECONNREFUSED' } }, {})).toContain('连接被拒绝')
    expect(describeConnectionFailure({ cause: { code: 'ENOTFOUND' } }, {})).toContain('主机名')
    expect(describeConnectionFailure(Object.assign(new Error('t'), { name: 'TimeoutError' }), { baseUrl: 'http://localhost:11434' })).toContain('本机模型超时')
  })
})
