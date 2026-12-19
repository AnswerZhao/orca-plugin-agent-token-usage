import { execFile } from 'node:child_process'
import { collectUsage, tokscaleBinary } from '../src/worker.ts'
import { TOKSCALE_CLIENTS } from '../src/usage.ts'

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

console.log(JSON.stringify({ range: { since, until }, equal: differences.length === 0, plugin, tokscale, differences }, null, 2))
process.exit(differences.length === 0 ? 0 : 1)
