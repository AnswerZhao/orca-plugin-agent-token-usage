import { execFile } from 'node:child_process'
import { collectPulse, collectUsage, pulseDates, tokscaleBinary } from '../src/worker.ts'
import { agentForClient, AGENTS, TOKSCALE_CLIENTS } from '../src/usage.ts'

const [since, until] = process.argv.slice(2)
if (!since || !until) {
  console.error('Usage: node scripts/compare.mjs YYYY-MM-DD YYYY-MM-DD')
  process.exit(2)
}

const clients = TOKSCALE_CLIENTS.join(',')
const keys = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']

function runTokscale(args) {
  return new Promise((resolve, reject) => {
    execFile(
      tokscaleBinary(),
      args,
      { maxBuffer: 64 * 1024 * 1024, timeout: 120000, env: { ...process.env, NO_COLOR: '1' } },
      (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout))
    )
  })
}

function empty() {
  return Object.fromEntries(keys.map((key) => [key, 0]))
}

function add(target, source) {
  for (const key of keys) target[key] += Number(source[key] || 0)
  target.total = keys.reduce((sum, key) => sum + target[key], 0)
}

const range = { preset: 'custom', since, until }
const snapshot = await collectUsage(range)
const stdout = await runTokscale([
  'models',
  '--json',
  '--offline',
  '--no-spinner',
  '--client',
  clients,
  '--group-by',
  'client,model',
  '--since',
  since,
  '--until',
  until
])
const models = JSON.parse(stdout)

const plugin = {}
const tokscale = {}
for (const client of clients.split(',')) {
  plugin[client] = { ...empty(), total: 0 }
  tokscale[client] = { ...empty(), total: 0 }
}
for (const client of clients.split(',')) {
  const counts = snapshot.clientTotals?.[client]
  if (!counts) continue
  for (const key of keys) plugin[client][key] = counts[key]
  plugin[client].total = counts.total
}
for (const entry of models.entries || []) {
  if (!tokscale[entry.client]) continue
  add(tokscale[entry.client], entry)
}

const differences = []
for (const client of Object.keys(plugin)) {
  for (const key of [...keys, 'total']) {
    if (plugin[client][key] !== tokscale[client][key]) {
      differences.push({ client, key, plugin: plugin[client][key], tokscale: tokscale[client][key] })
    }
  }
}

const pulse = await collectPulse(since < pulseDates()[0])
const pulseCovered = since >= pulse.dates[0] && until <= pulse.dates.at(-1)
const pulseLogical = {}
const tokscaleLogical = {}
for (const agent of AGENTS) {
  pulseLogical[agent.id] = { ...empty(), total: 0 }
  tokscaleLogical[agent.id] = { ...empty(), total: 0 }
}
const byModel = new Map()
function modelPair(agent, model) {
  const id = JSON.stringify([agent, model])
  if (!byModel.has(id)) byModel.set(id, { agent, model, pulse: empty(), tokscale: empty() })
  return byModel.get(id)
}

if (pulseCovered) {
  for (const row of pulse.modelSamples) {
    const date = pulse.dates[row.day]
    if (date < since || date > until) continue
    add(modelPair(row.agent, row.model).pulse, Object.fromEntries(keys.map((key, i) => [key, row.counts[i]])))
  }
  for (const agent of AGENTS) {
    pulse.dates.forEach((date, index) => {
      if (date < since || date > until) return
      const vector = pulse.daily[agent.id][index]
      add(pulseLogical[agent.id], {
        input: vector[0],
        output: vector[1],
        cacheRead: vector[2],
        cacheWrite: vector[3],
        reasoning: vector[4]
      })
    })
  }
  for (const entry of models.entries || []) {
    const agent = agentForClient(entry.client)
    if (!agent || !tokscaleLogical[agent]) continue
    add(tokscaleLogical[agent], entry)
    add(modelPair(agent, entry.model?.trim() || '未知模型').tokscale, entry)
  }
}
const logicalDifferences = []
if (pulseCovered) {
  for (const agent of Object.keys(pulseLogical)) {
    for (const key of [...keys, 'total']) {
      if (pulseLogical[agent][key] !== tokscaleLogical[agent][key]) {
        logicalDifferences.push({ agent, key, pulse: pulseLogical[agent][key], tokscale: tokscaleLogical[agent][key] })
      }
    }
  }
}

const modelDifferences = [...byModel.values()].filter(pair =>
  keys.some(key => pair.pulse[key] !== pair.tokscale[key])
)
const equal = modelDifferences.length === 0 && differences.length === 0 && pulseCovered && logicalDifferences.length === 0
console.log(JSON.stringify({
  range: { since, until },
  equal,
  plugin,
  tokscale,
  differences,
  agentModels: { compared: byModel.size, differences: modelDifferences },
  pulseLogical: {
    covered: pulseCovered,
    plugin: pulseCovered ? pulseLogical : null,
    tokscale: pulseCovered ? tokscaleLogical : null,
    differences: logicalDifferences
  }
}, null, 2))
process.exit(equal ? 0 : 1)
