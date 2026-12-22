import { ipcMain, BrowserWindow, session } from 'electron'
import { runtimeLogger } from '../services/runtime-logger'
import {
  readJsonFile,
  tryReadJsonFile,
  writeJsonFile,
  MODELS_CONFIG_PATH,
  GLOBAL_CONFIG_PATH,
  DEFAULT_GLOBAL_CONFIG,
} from '../utils/config-utils'
import type { GlobalConfig, LLMFinishReason, LLMRequest, ModelDiscoveryRequest, ModelProfile, TokenUsage } from '../../src/shared/ipc-channels'
import { isProjectSessionContext } from '../../src/shared/project-session-context'
import { LLMFactory } from '../llm/llm-factory'
import {
  CLOUD_CONNECTION_TEST_TIMEOUT_MS,
  LOCAL_CONNECTION_TEST_TIMEOUT_MS,
  describeConnectionFailure,
  isLocalEndpoint,
} from '../llm/response-safety'
import { resolveGenerationParameters } from '../llm/generation-parameter-policy'
import { getCurrentProjectPath } from '../database'
import { LLMHistoryRepository } from '../repositories/llm-repository'
import { projectAccess } from '../services/project-access'
import {
  ModelExecutionLeaseError,
  ModelExecutionLeaseRegistry,
} from '../services/model-execution-lease'
import { ModelDiscoveryService } from '../services/model-discovery-service'
import { ModelCapabilityProbe } from '../services/model-capability-probe'
import { safeConsole } from '../utils/safe-console'

interface ActiveStream {
  controller: AbortController
  recordCancelled: () => void
}

const activeStreams = new Map<string, ActiveStream>()

/**
 * 中止当前所有在途的流式请求（项目切换/关闭时调用）。
 *
 * 项目归属改变后，旧项目的在途请求不应继续跑：写库侧虽然已被会话校验拦下（不会写进新项目），
 * 但让它们自然跑完既浪费额度、也会让渲染层收到旧项目的流事件。
 * 中止后 provider 会走既有的 onError 路径，渲染层通过 llm:stream-error 收到终止结果。
 * 返回被中止的请求数（0 表示当时没有在途流）。
 */
export function abortActiveStreams(reason: string): number {
  const requestIds = [...activeStreams.keys()]
  for (const requestId of requestIds) {
    const stream = activeStreams.get(requestId)
    if (!stream) continue
    try {
      stream.recordCancelled()
      stream.controller.abort()
    } catch {
      // 单个流中止失败不影响其余流
    }
    activeStreams.delete(requestId)
  }
  if (requestIds.length > 0) {
    runtimeLogger.info('llm', '项目切换中止在途流', { count: requestIds.length, reason })
  }
  return requestIds.length
}
const CONNECTION_TEST_MAX_TOKENS = 1024
const CLOSED_EXECUTION_LEASE_TOMBSTONE_TTL_MS = 5 * 60_000

function loadModelConfigs(): ModelProfile[] {
  return readJsonFile<ModelProfile[]>(MODELS_CONFIG_PATH, [])
}

function saveModelConfigs(models: ModelProfile[]) {
  writeJsonFile(MODELS_CONFIG_PATH, models)
}

function getModelConfig(modelId: string): ModelProfile | null {
  const models = loadModelConfigs()
  return models.find((m) => m.id === modelId) ?? null
}

const LOCAL_PROXY_BYPASS = 'localhost,127.0.0.1,::1,0.0.0.0,.local,<local>'

function normalizeProxyHost(rawHost: string): string {
  return rawHost.trim().replace(/^(?:https?|socks5?):\/\//iu, '').replace(/\/+$/u, '')
}

function applyProxyConfig() {
  try {
    const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
    const host = config.proxy?.enabled && config.proxy.host ? normalizeProxyHost(config.proxy.host) : ''
    const port = Number(config.proxy?.port)
    if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
      const scheme = config.proxy?.type === 'socks5' ? 'socks5' : 'http'
      const proxyUrl = `${scheme}://${host}:${port}`
      process.env.HTTP_PROXY = proxyUrl
      process.env.HTTPS_PROXY = proxyUrl
      process.env.http_proxy = proxyUrl
      process.env.https_proxy = proxyUrl
      process.env.NO_PROXY = LOCAL_PROXY_BYPASS
      process.env.no_proxy = LOCAL_PROXY_BYPASS
      if (typeof session?.defaultSession?.setProxy === 'function') {
        void session.defaultSession.setProxy({
          proxyRules: `${scheme}=${host}:${port}`,
          proxyBypassRules: LOCAL_PROXY_BYPASS,
        }).catch(() => { /* ignore session proxy error */ })
      }
    } else {
      delete process.env.HTTP_PROXY
      delete process.env.HTTPS_PROXY
      delete process.env.http_proxy
      delete process.env.https_proxy
      delete process.env.NO_PROXY
      delete process.env.no_proxy
      if (typeof session?.defaultSession?.setProxy === 'function') {
        void session.defaultSession.setProxy({ mode: 'direct' }).catch(() => { /* ignore */ })
      }
    }
  } catch { /* 忽略 */ }
}

function normalizedLogUrl(baseUrl: string): string {
  try {
    const endpoint = new URL(baseUrl)
    endpoint.search = ''
    endpoint.hash = ''
    endpoint.username = ''
    endpoint.password = ''
    return endpoint.toString()
  } catch {
    return '(invalid-url)'
  }
}

function recordProviderOutcome(
  request: LLMRequest,
  model: ModelProfile,
  startedAt: number,
  outcome: {
    success: boolean
    usage?: TokenUsage
    error?: string
    finishReason?: LLMFinishReason
  },
): void {
  if (!isProjectSessionContext(request.projectSession)) return
  try {
    projectAccess.assertCurrentProjectContext(request.projectSession, getCurrentProjectPath())
    LLMHistoryRepository.logCall({
      modelId: model.id,
      modelName: model.name || model.modelName,
      purpose: request.purpose?.trim() || 'generation',
      promptTokens: outcome.usage?.promptTokens ?? null,
      completionTokens: outcome.usage?.completionTokens ?? null,
      totalTokens: outcome.usage?.totalTokens ?? null,
      durationMs: Math.max(0, Date.now() - startedAt),
      success: outcome.success,
      errorMessage: outcome.finishReason && outcome.finishReason !== 'stop'
        ? `finish:${outcome.finishReason}`
        : outcome.error,
      cacheHitTokens: outcome.usage?.promptCacheHitTokens ?? null,
      cacheMissTokens: outcome.usage?.promptCacheMissTokens ?? null,
    })
  } catch (error) {
    // Statistics are diagnostic only and must never change generation outcome.
    safeConsole.warn('[InkWeaver] LLM call statistics were not recorded.', error)
  }
}

export function registerLLMController() {
  const modelExecutionLeases = new ModelExecutionLeaseRegistry({ loadModel: getModelConfig })
  const modelDiscovery = new ModelDiscoveryService()
  const closedExecutionLeaseTombstones = new Map<string, number>()

  const pruneClosedExecutionLeaseTombstones = (now: number) => {
    for (const [leaseId, expiresAt] of closedExecutionLeaseTombstones) {
      if (expiresAt <= now) closedExecutionLeaseTombstones.delete(leaseId)
    }
  }

  ipcMain.handle('llm:begin-execution-lease', async (_event, modelId: string) => {
    try {
      const lease = modelExecutionLeases.begin(modelId)
      runtimeLogger.info('llm', '模型执行租约已创建', {
        modelId,
        modelName: lease.modelName,
        contextWindowTokens: lease.capabilityEvidence?.contextWindowTokens ?? null,
        maxOutputTokens: lease.capabilityEvidence?.maxOutputTokens ?? null,
        reasoning: lease.capabilityEvidence?.reasoning ?? null,
        source: lease.capabilityEvidence?.source,
      })
      return { success: true, lease }
    } catch (error) {
      if (error instanceof ModelExecutionLeaseError && error.code === 'MODEL_NOT_FOUND') {
        return {
          success: false,
          errorCode: 'MODEL_NOT_FOUND' as const,
          error: '指定的生成模型不存在或已被删除。',
        }
      }
      return {
        success: false,
        errorCode: 'LEASE_BEGIN_FAILED' as const,
        error: '无法创建模型执行租约。',
      }
    }
  })

  ipcMain.handle('llm:close-execution-lease', async (_event, leaseId: string) => {
    const now = Date.now()
    pruneClosedExecutionLeaseTombstones(now)
    if (modelExecutionLeases.close(leaseId)) {
      closedExecutionLeaseTombstones.set(
        leaseId,
        now + CLOSED_EXECUTION_LEASE_TOMBSTONE_TTL_MS,
      )
      return { success: true }
    }
    if (closedExecutionLeaseTombstones.has(leaseId)) return { success: true }
    return { success: false, error: '模型执行租约无效或已关闭' }
  })

  ipcMain.handle('llm:generate', async (_event, request: LLMRequest) => {
    const startedAt = Date.now()
    let model: ModelProfile | null = null
    try {
      applyProxyConfig()
      model = request.modelExecutionLeaseId
        ? modelExecutionLeases.resolve(request.modelExecutionLeaseId)
        : getModelConfig(request.modelId)
      if (!model) return { success: false, content: '', finishReason: 'error', error: '未找到模型配置' }

      const provider = LLMFactory.getProvider(model)
      const result = await provider.generate(
        model,
        request.messages,
        resolveGenerationParameters(model, request),
      )
      if (!result.success) {
        runtimeLogger.warn('llm', '非流式生成未正常完成', {
          purpose: request.purpose ?? 'generation',
          finishReason: result.finishReason,
          maxTokens: request.maxTokens ?? null,
          outputChars: result.content.length,
          elapsedMs: Date.now() - startedAt,
        })
      }
      recordProviderOutcome(request, model, startedAt, result)
      return result
    } catch (error) {
      if (model) recordProviderOutcome(request, model, startedAt, { success: false, error: String(error) })
      return { success: false, content: '', finishReason: 'error', error: String(error) }
    }
  })

  ipcMain.handle('llm:generate-stream', async (event, requestId: string, request: LLMRequest) => {
    applyProxyConfig()
    const streamStartedAt = Date.now()
    runtimeLogger.info('llm', '流式生成开始', {
      requestId,
      modelId: request.modelId,
      purpose: request.purpose ?? 'generation',
      reasoningStage: request.reasoningStage ?? null,
      messageCount: request.messages?.length ?? 0,
      messageChars: (request.messages ?? []).reduce((sum, m) => sum + (m.content?.length ?? 0), 0),
      maxTokens: request.maxTokens ?? null,
    })
    let model: ModelProfile | null
    try {
      model = request.modelExecutionLeaseId
        ? modelExecutionLeases.resolve(request.modelExecutionLeaseId)
        : getModelConfig(request.modelId)
    } catch (error) {
      runtimeLogger.error('llm', '流式生成获取模型失败', { requestId, error: String(error) })
      return { requestId, started: false, error: String(error) }
    }
    if (!model) {
      runtimeLogger.error('llm', '流式生成未找到模型', { requestId, modelId: request.modelId })
      return { requestId, started: false }
    }
    const generationParameters = resolveGenerationParameters(model, request)

    const abortController = new AbortController()
    const startedAt = Date.now()
    let recorded = false
    const recordOnce = (outcome: { success: boolean; usage?: TokenUsage; error?: string }) => {
      if (recorded) return
      recorded = true
      recordProviderOutcome(request, model, startedAt, outcome)
    }
    activeStreams.set(requestId, {
      controller: abortController,
      recordCancelled: () => recordOnce({ success: false, error: 'cancelled' }),
    })
    const win = BrowserWindow.fromWebContents(event.sender)
    const sendToWindow = (channel: string, payload: unknown): void => {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
      try {
        win.webContents.send(channel, payload)
      } catch {
        // The window can be destroyed after the lifecycle checks and before send.
      }
    }

    const provider = LLMFactory.getProvider(model)
    
    // We do not await this globally since it's streaming independently
    provider.generateStream(model, request.messages, {
      ...generationParameters,
      signal: abortController.signal,
      onChunk: (chunk: string) => sendToWindow('llm:stream-chunk', { requestId, chunk }),
      onDiagnostics: diagnostics => {
        if (diagnostics.normalizedFinishReason === 'stop' && !diagnostics.fallbackAttempted) return
        const message = diagnostics.fallbackAttempted && diagnostics.normalizedFinishReason === 'stop'
          ? 'Gemini 流式响应经非流式请求恢复'
          : 'Gemini 流完成证据异常'
        if (diagnostics.normalizedFinishReason === 'stop') {
          runtimeLogger.info('llm', message, { requestId, ...diagnostics })
        } else {
          runtimeLogger.warn('llm', message, { requestId, ...diagnostics })
        }
      },
      onDone: (fullText: string, usage?: TokenUsage, finishReason?: LLMFinishReason) => {
        const terminalReason: LLMFinishReason = finishReason ?? 'unknown'
        const success = terminalReason === 'stop'
        const cacheHit = usage?.promptCacheHitTokens ?? null
        const cacheMiss = usage?.promptCacheMissTokens ?? null
        const cacheHitRate = cacheHit !== null && cacheMiss !== null && (cacheHit + cacheMiss) > 0
          ? Math.round((cacheHit / (cacheHit + cacheMiss)) * 100)
          : null
        runtimeLogger.info('llm', '流式生成完成', {
          requestId,
          finishReason: terminalReason,
          outputChars: fullText?.length ?? 0,
          elapsedMs: Date.now() - streamStartedAt,
          cacheHitTokens: cacheHit,
          cacheMissTokens: cacheMiss,
          cacheHitRatePct: cacheHitRate,
          usage,
        })
        recordOnce({ success, usage, error: success ? undefined : `finish:${terminalReason}` })
        sendToWindow('llm:stream-done', {
          requestId,
          fullText,
          usage,
          finishReason: terminalReason,
        })
        activeStreams.delete(requestId)
      },
      onError: (error: string) => {
        runtimeLogger.error('llm', '流式生成失败', {
          requestId,
          error,
          elapsedMs: Date.now() - streamStartedAt,
        })
        recordOnce({ success: false, error })
        sendToWindow('llm:stream-error', { requestId, error })
        activeStreams.delete(requestId)
      },
    })

    return { requestId, started: true }
  })

  ipcMain.handle('llm:cancel', async (_event, requestId: string) => {
    const stream = activeStreams.get(requestId)
    if (stream) {
      runtimeLogger.warn('llm', '流式生成被取消', { requestId })
      stream.recordCancelled()
      stream.controller.abort()
      activeStreams.delete(requestId)
      return { success: true }
    }
    return { success: false }
  })

  ipcMain.handle('llm:list-models', async () => loadModelConfigs())

  ipcMain.handle('llm:discover-models', async (_event, request: ModelDiscoveryRequest) => {
    try {
      applyProxyConfig()
      return await modelDiscovery.discoverModels(request)
    } catch {
      return { success: false, errorCode: 'invalid_response' as const }
    }
  })

  ipcMain.handle('llm:probe-model-capabilities', async (_event, profile: ModelProfile) => {
    try {
      applyProxyConfig()
      const probe = new ModelCapabilityProbe()
      const result = await probe.probe(profile)
      runtimeLogger.info('llm', '模型能力探测完成', {
        modelName: profile.modelName,
        baseUrl: normalizedLogUrl(profile.baseUrl),
        result,
      })
      return result
    } catch (error) {
      runtimeLogger.warn('llm', '模型能力探测失败', { error: String(error) })
      return {
        contextWindowTokens: null,
        maxOutputTokens: null,
        modelVerified: false,
        source: 'unknown' as const,
        elapsedMs: 0,
      }
    }
  })

  ipcMain.handle('llm:save-model', async (_event, model: ModelProfile) => {
    try {
      const models = loadModelConfigs()
      const idx = models.findIndex((m) => m.id === model.id)
      if (idx >= 0) models[idx] = model
      else models.push(model)
      saveModelConfigs(models)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('llm:delete-model', async (_event, modelId: string) => {
    let originalConfig: GlobalConfig | undefined
    let configChanged = false
    try {
      const modelsRead = tryReadJsonFile<ModelProfile[]>(MODELS_CONFIG_PATH)
      if (modelsRead.status === 'error') throw modelsRead.error
      const originalModels = modelsRead.status === 'ok' ? modelsRead.value : []
      const configRead = tryReadJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH)
      if (configRead.status === 'error') throw configRead.error
      originalConfig = configRead.status === 'ok'
        ? configRead.value
        : { ...DEFAULT_GLOBAL_CONFIG }

      const nextConfig = { ...originalConfig }
      if (nextConfig.defaultModelId === modelId) {
        nextConfig.defaultModelId = null
        configChanged = true
      }
      if (nextConfig.defaultEmbeddingModelId === modelId) {
        nextConfig.defaultEmbeddingModelId = null
        configChanged = true
      }

      // 先清除引用，再删除被引用对象。若第二个文件写入失败，回滚配置；
      // 即使回滚也失败，配置中只会缺少默认值，不会悬空指向已删除模型。
      if (configChanged) writeJsonFile(GLOBAL_CONFIG_PATH, nextConfig)
      try {
        saveModelConfigs(originalModels.filter(model => model.id !== modelId))
      } catch (error) {
        if (configChanged) {
          try {
            writeJsonFile(GLOBAL_CONFIG_PATH, originalConfig)
          } catch (rollbackError) {
            throw new Error(`${String(error)}；恢复默认模型配置失败：${String(rollbackError)}`)
          }
        }
        throw error
      }
      return {
        success: true,
        defaultModelId: nextConfig.defaultModelId,
        defaultEmbeddingModelId: nextConfig.defaultEmbeddingModelId ?? null,
      }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('llm:set-default-model', async (_event, modelId: string | null) => {
    try {
      const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
      config.defaultModelId = modelId
      writeJsonFile(GLOBAL_CONFIG_PATH, config)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('llm:get-default-model', async () => {
    const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
    return config.defaultModelId
  })

  ipcMain.handle('llm:set-default-embedding-model', async (_event, modelId: string | null) => {
    try {
      const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
      config.defaultEmbeddingModelId = modelId
      writeJsonFile(GLOBAL_CONFIG_PATH, config)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('llm:get-default-embedding-model', async () => {
    const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
    return config.defaultEmbeddingModelId ?? null
  })

  ipcMain.handle('llm:test-connection', async (
    _event,
    model: ModelProfile,
    creativeStrategy: LLMRequest['creativeStrategy'] = 'auto',
  ) => {
    try {
      applyProxyConfig()
      
      const messages = [{ role: 'user', content: 'Say "hello" and nothing else.' }]
      const provider = LLMFactory.getProvider(model)
      
      let result = { success: true, error: undefined as undefined | string }
      if (model.purposes?.includes('embedding')) {
        const { generateEmbeddings } = await import('../embedding')
        await generateEmbeddings(['hello'], model.protocol, model)
      } else {
        const testTimeoutMs = isLocalEndpoint(model.baseUrl)
          ? LOCAL_CONNECTION_TEST_TIMEOUT_MS
          : CLOUD_CONNECTION_TEST_TIMEOUT_MS
        const res = await provider.generate(
          model,
          messages,
          {
            ...resolveGenerationParameters(model, {
              // 推理模型可能先消耗 reasoning tokens；预算过小会把可用连接误判为截断失败。
              maxTokens: CONNECTION_TEST_MAX_TOKENS,
              reasoningStage: 'general',
              creativeStrategy,
            }),
            signal: AbortSignal.timeout(testTimeoutMs),
          },
        )
        result = { success: res.success, error: res.error }
      }
      
      return { success: result.success, error: result.error }
    } catch (error) {
      return { success: false, error: describeConnectionFailure(error, model) }
    }
  })
}
