import {
  buildPulseData,
  type AgentId,
  type PulseData,
  type PulseVector,
  type SourceStatus
} from './usage.ts'

const DAY_MS = 24 * 60 * 60 * 1000

function dateText(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function fixtureDates(days = 180): string[] {
  const end = new Date()
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate())
  start.setDate(start.getDate() - (days - 1))
  return Array.from({ length: days }, (_, index) => dateText(new Date(start.getTime() + index * DAY_MS)))
}

function sources(overrides: Partial<Record<AgentId, Partial<SourceStatus>>> = {}): Record<AgentId, SourceStatus> {
  const base: Record<AgentId, SourceStatus> = {
    codex: {
      exists: true,
      paths: ['/home/me/.codex/sessions'],
      detail: '读取本地 sessions。'
    },
    claude: {
      exists: true,
      paths: ['/home/me/.claude/projects'],
      detail: '读取本地 projects。'
    },
    antigravity: {
      exists: true,
      paths: [
        '/home/me/.gemini/antigravity/conversations',
        '/home/me/.gemini/antigravity-cli/conversations'
      ],
      detail: '直接读取 IDE 与 CLI .db；同一报告内按 responseId 去重。'
    },
    'devin-cli': {
      exists: true,
      paths: ['/home/me/.local/share/devin/cli/sessions.db'],
      detail: '读取本地 sessions.db。'
    },
    pi: {
      exists: true,
      paths: ['/home/me/.pi/agent/sessions'],
      detail: '读取本地 agent sessions JSONL。'
    }
  }
  for (const id of Object.keys(overrides) as AgentId[]) {
    base[id] = { ...base[id], ...overrides[id] }
  }
  return base
}

function tokenRow(client: string, scale: number, cacheScale = 8) {
  return {
    client,
    modelId: `${client}-model`,
    providerId: 'fixture',
    tokens: {
      input: 1000 * scale,
      output: 180 * scale,
      cacheRead: 1000 * scale * cacheScale,
      cacheWrite: 80 * scale,
      reasoning: 30 * scale
    },
    messages: 2 * scale
  }
}

function hourlyReport(scale: number, hours: number[]) {
  return {
    entries: hours.map((hour) => ({
      hour: `${fixtureDates().at(-1)} ${String(hour).padStart(2, '0')}:00`,
      input: 500 * scale,
      output: 90 * scale,
      cacheRead: 3500 * scale,
      cacheWrite: 30 * scale,
      messageCount: scale
    }))
  }
}

export function fixturePulse(): PulseData {
  const dates = fixtureDates()
  const contributions = dates.map((date, index) => {
    const active = index > 44
    const recent = index > 52
    return {
      date,
      clients: active
        ? [
            tokenRow('codex', 2 + (index % 5), 9),
            ...(index % 3 ? [] : [tokenRow('claude', 1, 6)]),
            tokenRow('antigravity-extension', recent ? 2 : 1, 10),
            tokenRow('antigravity-cli', recent ? 5 : 3, 11),
            tokenRow('devin-cli', 8 + (index % 4), 12),
            tokenRow('pi', 3 + (index % 3), 7)
          ]
        : []
    }
  })

  return buildPulseData({
    graph: { contributions },
    hourlyByAgent: {
      codex: hourlyReport(2, [8, 9, 10, 11, 13, 14]),
      claude: hourlyReport(1, [10, 11]),
      antigravity: hourlyReport(4, [9, 10, 11, 12, 13, 14, 15]),
      'devin-cli': hourlyReport(8, [0, 1, 2, 8, 9, 10, 11, 12, 13, 14, 15]),
      pi: hourlyReport(3, [9, 10, 15, 16])
    },
    dates,
    sources: sources(),
    tokscaleVersion: '4.25.0',
    tokscalePath: '/opt/homebrew/bin/tokscale',
    warnings: ['Warning: 35 of 838 inspected rollout files contain Codex activity but no supported usage records for the selected clients (for example, sessions interrupted before a usage event was recorded). Recorded token totals omit these files.'],
    diagnostics: [],
    generatedAt: new Date().toISOString(),
    timings: { graphMs: 10, hourlyMs: 8, totalMs: 22 }
  })
}

export function missingPulse(): PulseData {
  const data = fixturePulse()
  data.modelSamples = data.modelSamples.filter(row => row.agent !== 'antigravity')
  data.daily.antigravity = data.daily.antigravity.map(() => [0, 0, 0, 0, 0, 0] as PulseVector)
  data.hourly.antigravity = data.hourly.antigravity.map(() => [0, 0, 0, 0, 0, 0] as PulseVector)
  data.agents = data.agents.map((agent) =>
    agent.id === 'antigravity'
      ? {
          ...agent,
          source: {
            exists: false,
            paths: agent.source.paths,
            detail: 'IDE .db 缺失，CLI .db 缺失。'
          },
          status: 'missing',
          statusText: '未找到本地数据：IDE .db 缺失，CLI .db 缺失。'
        }
      : agent
  )
  return data
}
