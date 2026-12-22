import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include, { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresets, { entryListProblem } from '@deepseek-ai/dsh-agent-preset-registry'
import * as yaml from 'js-yaml'
import { describe, expect, it, vi } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function yamlList(path: string): Promise<unknown[]> {
  const value = parseEntryYaml(await readFile(path, 'utf8'))
  if (!Array.isArray(value)) throw new TypeError(`${path} must contain a YAML list`)
  return value
}

describe('installable AI novel bundle', () => {
  it('keeps an independent public MIT package face linked to its source repository', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    expect(manifest.private).toBeUndefined()
    expect(manifest.license).toBe('MIT')
    expect(manifest.packageManager).toBe('pnpm@11.11.0')
    expect(manifest.publishConfig).toEqual({ access: 'public' })
    expect(manifest.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/shuishuipingan/InkWeaver.git',
      directory: 'plugins/inkweaver-dsh',
    })
    expect(manifest.bugs).toEqual({ url: 'https://github.com/shuishuipingan/InkWeaver/issues' })
    expect(manifest.homepage).toBe('https://github.com/shuishuipingan/InkWeaver/tree/main/plugins/inkweaver-dsh#readme')
    expect(manifest.keywords).toContain('dsh-plugin')
    expect(manifest.engines?.dsh).toBe('^0.3.0-rc.3')
    for (const packagedFile of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
      await expect(readFile(join(root, packagedFile), 'utf8')).resolves.toContain('MIT')
    }
    const iconBytes = await readFile(join(root, 'icon.png'))
    expect(iconBytes.byteLength).toBeGreaterThan(0)
    expect(iconBytes.byteLength).toBeLessThanOrEqual(256 * 1024)
    for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
      const meta = JSON.parse(await readFile(join(root, localeFile), 'utf8')) as { meta?: { title?: string; description?: string } }
      expect(meta.meta?.title).toBeTruthy()
      expect(meta.meta?.description).toBeTruthy()
    }
  })

  it('loads its declared patch through the real Cordis Loader', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      dsh?: { bundle?: { patch?: string }; client?: { platform?: string; inject?: string[] } }
    }
    expect(manifest.dsh).toMatchObject({
      bundle: { patch: './cordis.patch.yml' },
      client: {
        platform: 'web',
        inject: [
          '@deepseek-ai/dsh-client-connection',
          '@deepseek-ai/dsh-client-ui-layout',
          '@deepseek-ai/dsh-client-ui-session',
          '@deepseek-ai/dsh-client-ui-settings',
          '@deepseek-ai/dsh-client-ui-sidebar',
          '@deepseek-ai/dsh-client-ui-workspace',
        ],
      },
    })
    const patches = await yamlList(join(root, manifest.dsh!.bundle!.patch!))
    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(root).href + '/'
    const handle = vi.fn(() => async () => {})
    const intercept = vi.fn(() => async () => {})
    ctx.provide('connection' as never, { rpc: { handle, intercept } } as never)
    ctx.provide('workspaceRegistry' as never, { get: () => undefined } as never)
    ctx.provide('settings' as never, { configure: vi.fn(() => () => {}) } as never)
    ctx.provide('webServer' as never, { register: vi.fn(() => async () => {}) } as never)
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    try {
      await ctx.loader.create({
        name: 'cordis:include',
        config: {
          path: pathToFileURL(join(root, 'tests', 'fixtures', 'empty.cordis.yml')).href,
          patches,
        },
      })
      await ctx.loader.await()
      const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'inkweaver')
      expect(entry?.options.name).toBe('@shuishuipingan/inkweaver-dsh')
      expect(entry?.fiber).toBeDefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('is discovered by the Harness preset registry and mounts only the novel composition', async () => {
    const presetRoot = join(root, 'presets', 'inkweaver')
    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(root).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    ctx.provide('sessionProjections' as never, {
      register: () => Promise.resolve({ dispose: () => {}, read: () => null, drive: () => {} }),
    } as never)
    ctx.provide('agents' as never, { list: () => [], get: () => undefined } as never)
    ctx.provide('systemPrompt' as never, { section: () => () => {}, context: () => () => {}, variable: () => () => {}, getSectionOrder: () => 0 } as never)
    ctx.provide('workingDirectory' as never, { resolve: () => root, current: () => root } as never)
    ctx.provide('execHosts' as never, { list: () => [] } as never)
    ctx.provide('tools' as never, { register: () => () => {}, restrict: () => () => {} } as never)
    ctx.provide('workspaceRegistry' as never, { get: () => undefined } as never)
    await ctx.plugin(AgentPresets, { default: 'inkweaver' })
    await ctx.loader.await()

    const rows = await yamlList(join(presetRoot, 'agent.cordis.yml')) as Array<{
      id?: string
      name?: string
      config?: { prefix?: string }
    }>
    expect(rows.map(row => [row.id, row.name])).toEqual([
      ['persona', '@deepseek-ai/dsh-persona'],
      ['agent-instructions', '@deepseek-ai/dsh-agent-instructions'],
      ['novel-agent', '@shuishuipingan/inkweaver-dsh/agent'],
    ])
    expect(entryListProblem(rows, 'inkweaver')).toBeUndefined()
    const metadata = yaml.load(await readFile(join(presetRoot, 'preset.yml'), 'utf8')) as { name?: string; description?: string }
    expect(metadata).toMatchObject({ name: '织墨' })
    // The shipped preset also mounts @deepseek-ai/dsh-agent-instructions, which starts
    // only inside a real Host realm (execHosts/profile services). This stub composition
    // asserts the novel tools and persona rows, so the loader row is omitted here.
    await ctx.agentPresets.register({
      id: 'inkweaver',
      name: metadata.name,
      description: metadata.description,
      plugins: rows.filter(row => row.id !== 'agent-instructions') as never,
    })
    const preset = (await ctx.agentPresets.list()).find(candidate => candidate.id === 'inkweaver')
    expect(preset).toMatchObject({ name: '织墨' })
    expect(preset?.broken).toBeUndefined()
    expect(JSON.stringify(rows)).not.toMatch(/bash|shell|tool-fs|str-replace|code-mode/i)
    const persona = rows.find(row => row.id === 'persona')?.config?.prefix ?? ''
    expect(persona).toContain('auto：')
    expect(persona).toContain('fluent-drafting：')
    expect(persona).toContain('consistency-first：')
    expect(persona).toContain('deep-planning：')
    expect(persona).not.toMatch(/reasoningEffort|reasoning[_ -]?effort/i)
    const readme = await readFile(join(root, 'README.md'), 'utf8')
    const documentedPersona = /##### Stable novel persona\r?\n\r?\n```markdown\r?\n([\s\S]*?)\r?\n```/.exec(readme)?.[1]
    expect(documentedPersona?.replaceAll('\r\n', '\n')).toBe(persona)
    await ctx.fiber.dispose()
  })
})
