/** Verify that Cordis loads the emitted Host entry and Harness discovers the shipped preset. */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import Include, { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresets, { entryListProblem } from '@deepseek-ai/dsh-agent-preset-registry'
import yaml from 'js-yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
for (const packagedLicenseFile of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'icon.png']) {
  const bytes = await readFile(join(root, packagedLicenseFile))
  if (!manifest.files.includes(packagedLicenseFile)) {
    throw new Error(`${packagedLicenseFile} must be declared in package files`)
  }
  if (packagedLicenseFile === 'icon.png' && (bytes.byteLength === 0 || bytes.byteLength > 256 * 1024)) {
    throw new Error(`icon.png must be non-empty and <= 256 KiB (got ${bytes.byteLength})`)
  }
}
for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
  const meta = JSON.parse(await readFile(join(root, localeFile), 'utf8'))
  if (!meta?.meta?.title || !meta?.meta?.description) {
    throw new Error(`${localeFile} must declare meta.title and meta.description`)
  }
}
const clientSource = await readFile(join(root, 'lib', 'client.js'), 'utf8')
if (!clientSource.includes('pluginCss') || !clientSource.includes('aiNovelContextDrawer')) {
  throw new Error('The emitted Client entry must carry its owned context-window styles')
}
if (/require\(["']\.\/style\.css["']\)/.test(clientSource)) {
  throw new Error('The emitted Client entry must not depend on a separately loaded stylesheet')
}
let clientHandoff
runInNewContext(clientSource, {
  window: { __ModuleLoader__: { load: handoff => { clientHandoff = handoff } } },
})
if (clientHandoff?.id !== manifest.name || typeof clientHandoff.factory !== 'function') {
  throw new Error('The emitted Client entry did not register its declared package id')
}
const clientModules = new Map([
  ['react', await import('react')],
  ['react/jsx-runtime', await import('react/jsx-runtime')],
  ['react-dom', await import('react-dom')],
])
const clientExports = clientHandoff.factory(specifier => {
  if (!clientModules.has(specifier)) throw new Error(`Unexpected emitted Client external: ${specifier}`)
  return clientModules.get(specifier)
})
if (typeof clientExports.apply !== 'function' || 'default' in clientExports) {
  throw new Error('The emitted Client factory must return named apply without a default export')
}
const patchPath = join(root, manifest.dsh.bundle.patch)
const patches = parseEntryYaml(await readFile(patchPath, 'utf8'))
if (!Array.isArray(patches)) throw new TypeError(`${patchPath} must contain a YAML list`)

const host = new Context()
host.baseUrl = pathToFileURL(root).href + '/'
let setupRegistered = false
const setupRoutes = []
host.provide('connection', {
  fetch: {
    register(route) {
      if (!route.path.startsWith('/api/inkweaver/')) {
        throw new Error(`The emitted Host entry registered an unexpected setup route: ${route.path}`)
      }
      setupRoutes.push(route)
      setupRegistered = true
      return async () => {}
    },
  },
})
host.provide('workspaceRegistry', { get: () => undefined })
host.provide('settings', { configure: () => () => {} })
host.provide('webServer', { register: () => async () => {} })
await host.plugin(Loader)
host.loader.builtins.include = Include
const builtModule = await import(pathToFileURL(join(root, manifest.main)).href)
if ('default' in builtModule) throw new Error('The emitted Host entry must not add a default export')
const unwrapped = host.loader.unwrapExports(builtModule)
if (unwrapped !== builtModule || unwrapped.name !== 'inkweaver' || typeof unwrapped.apply !== 'function') {
  throw new Error('Loader export unwrapping did not preserve the emitted Host plugin')
}
const v2AgentModule = await import(pathToFileURL(join(root, 'lib', 'agent-v2.js')).href)
if ('default' in v2AgentModule) throw new Error('The emitted V2 agent entry must not add a default export')
const v2Agent = host.loader.unwrapExports(v2AgentModule)
if (v2Agent !== v2AgentModule || v2Agent.name !== 'inkweaver-agent-v2'
  || typeof v2Agent.apply !== 'function'
  || JSON.stringify(v2Agent.inject) !== JSON.stringify(['agents', 'systemPrompt', 'tools', 'workspaceRegistry'])) {
  throw new Error('The emitted V2 agent entry must declare its Workspace registry dependency')
}

try {
  await host.loader.create({
    name: 'cordis:include',
    config: {
      path: pathToFileURL(join(root, 'tests', 'fixtures', 'empty.cordis.yml')).href,
      patches,
    },
  })
  await host.loader.await()
  const entry = [...host.loader.entries()].find(candidate => candidate.options.id === 'inkweaver')
  if (entry?.fiber === undefined) throw new Error('Cordis Loader did not mount the emitted Host entry')
  if (!setupRegistered || setupRoutes.length < 1) throw new Error('The emitted Host entry did not register its shared-API setup routes')
} finally {
  await host.fiber.dispose()
}

const roster = new Context()
roster.baseUrl = pathToFileURL(root).href + '/'
await roster.plugin(Loader)
roster.loader.builtins.include = Include
roster.provide('sessionProjections', {
  register: () => Promise.resolve({ dispose: () => {}, read: () => null, drive: () => {} }),
})
roster.provide('agents', { list: () => [], get: () => undefined })
roster.provide('systemPrompt', { section: () => () => {}, context: () => () => {}, variable: () => () => {}, getSectionOrder: () => 0, register: () => () => {}, registerSection: () => () => {}, registerContext: () => () => {}, registerVariable: () => () => {} })
roster.provide('workingDirectory', { resolve: () => root, current: () => root })
roster.provide('execHosts', { list: () => [] })
roster.provide('tools', { register: () => () => {}, restrict: () => () => {} })
roster.provide('workspaceRegistry', { get: () => undefined })
await roster.plugin(AgentPresets, { default: 'inkweaver' })
await roster.loader.await()

try {
  for (const [id, expectedName] of [['inkweaver', '织墨'], ['inkweaver-v2', '织墨 V2']]) {
    const meta = yaml.load(await readFile(join(root, 'presets', id, 'preset.yml'), 'utf8'))
    const plugins = parseEntryYaml(await readFile(join(root, 'presets', id, 'agent.cordis.yml'), 'utf8'))
    if (!Array.isArray(plugins)) throw new Error(`Preset ${id} agent.cordis.yml must be a YAML list`)
    const problem = entryListProblem(plugins, id)
    if (problem !== undefined) throw new Error(`Preset ${id} entry list invalid: ${problem}`)
    if (meta?.name !== expectedName) throw new Error(`Preset ${id} metadata mismatch: ${JSON.stringify(meta)}`)
    // The shipped composition also mounts @deepseek-ai/dsh-agent-instructions,
    // which starts only inside a real Host realm; the verification roster mounts
    // the persona and novel tool rows that this gate actually asserts.
    await roster.agentPresets.register({
      id,
      name: meta.name,
      description: meta.description,
      plugins: plugins.filter(row => row.id !== 'agent-instructions'),
    })
  }
  const presets = await roster.agentPresets.list()
  for (const [id, name] of [['inkweaver', '织墨'], ['inkweaver-v2', '织墨 V2']]) {
    const preset = presets.find(candidate => candidate.id === id)
    if (preset === undefined || preset.name !== name) {
      throw new Error(`Harness did not register preset ${id}: ${JSON.stringify(preset)}`)
    }
    if (preset.broken !== undefined) {
      throw new Error(`Harness preset ${id} reported broken: ${preset.broken}`)
    }
  }
} finally {
  await roster.fiber.dispose()
}
