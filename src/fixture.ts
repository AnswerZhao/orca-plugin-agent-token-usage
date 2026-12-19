import {
  buildSnapshot,
  type AgentId,
  type SourceStatus,
  type UsageSnapshot
} from './usage.ts'

function sources(overrides: Partial<Record<AgentId, Partial<SourceStatus>>> = {}): Record<AgentId, SourceStatus> {
  const base: Record<AgentId, SourceStatus> = {
    codex: {
      exists: true,
      paths: ['/home/me/.codex/sessions'],
      detail: 'tokscale client: codex；读取本地 sessions。'
    },
    claude: {
      exists: true,
      paths: ['/home/me/.claude/projects'],
      detail: 'tokscale client: claude；读取本地 projects。'
    },
    'antigravity-extension': {
      exists: true,
      paths: ['/home/me/.gemini/antigravity/conversations'],
      detail: 'tokscale client: antigravity-extension；直接读取 2 个本地 .db。'
    },
    'antigravity-cli': {
      exists: true,
      paths: ['/home/me/.gemini/antigravity-cli/conversations'],
      detail: 'tokscale client: antigravity-cli；直接读取 3 个 CLI .db；同一报告内按 responseId 去重。'
    },
    'devin-cli': {
      exists: true,
      paths: ['/home/me/.local/share/devin/cli/sessions.db'],
      detail: 'tokscale client: devin-cli；读取本地 sessions.db。'
    }
  }
  for (const id of Object.keys(overrides) as AgentId[]) {
    base[id] = { ...base[id], ...overrides[id] }
  }
  return base
}

export function fixtureSnapshot(): UsageSnapshot {
  return buildSnapshot({
    graph: {
      contributions: [
        {
          date: '2026-12-18',
          clients: [
            {
              client: 'codex',
              modelId: 'gpt-6.3-astra',
              providerId: 'openai',
              tokens: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, reasoning: 30 },
              messages: 4
            },
            {
              client: 'claude',
              modelId: 'claude-opus-5-5',
              providerId: 'anthropic',
              tokens: { input: 500, output: 100, cacheRead: 900, cacheWrite: 40, reasoning: 0 },
              messages: 3
            }
          ]
        },
        {
          date: '2026-12-19',
          clients: [
            {
              client: 'antigravity-extension',
              modelId: 'gemini-4-neon',
              providerId: 'google',
              tokens: { input: 700, output: 80, cacheRead: 1200, cacheWrite: 0, reasoning: 10 },
              messages: 2
            },
            {
              client: 'antigravity-cli',
              modelId: 'gemini-4-hydrogen-tiered-high',
              providerId: 'google',
              tokens: { input: 5000, output: 400, cacheRead: 6000, cacheWrite: 200, reasoning: 50 },
              messages: 7
            },
            {
              client: 'devin-cli',
              modelId: 'swe-2-1',
              providerId: 'devin',
              tokens: { input: 2000, output: 300, cacheRead: 5000, cacheWrite: 100, reasoning: 0 },
              messages: 5
            }
          ]
        }
      ]
    },
    workspaceModels: {
      entries: [
        {
          client: 'codex',
          workspaceKey: '/repo/app',
          workspaceLabel: 'app',
          model: 'gpt-6.3-astra',
          provider: 'openai',
          input: 1000,
          output: 200,
          cacheRead: 3000,
          cacheWrite: 0,
          reasoning: 30,
          messageCount: 4
        },
        {
          client: 'claude',
          workspaceKey: '/repo/app',
          workspaceLabel: 'app',
          model: 'claude-opus-5-5',
          provider: 'anthropic',
          input: 500,
          output: 100,
          cacheRead: 900,
          cacheWrite: 40,
          reasoning: 0,
          messageCount: 3
        },
        {
          client: 'antigravity-extension',
          workspaceKey: '/repo/launcher',
          workspaceLabel: 'launcher',
          model: 'gemini-4-neon',
          provider: 'google',
          input: 700,
          output: 80,
          cacheRead: 1200,
          cacheWrite: 0,
          reasoning: 10,
          messageCount: 2
        },
        {
          client: 'antigravity-cli',
          workspaceKey: '/repo/cliapp',
          workspaceLabel: 'cliapp',
          model: 'gemini-4-hydrogen-tiered-high',
          provider: 'google',
          input: 5000,
          output: 400,
          cacheRead: 6000,
          cacheWrite: 200,
          reasoning: 50,
          messageCount: 7
        },
        {
          client: 'devin-cli',
          workspaceKey: '/repo/app',
          workspaceLabel: 'app',
          model: 'swe-2-1',
          provider: 'devin',
          input: 2000,
          output: 300,
          cacheRead: 5000,
          cacheWrite: 100,
          reasoning: 0,
          messageCount: 5
        }
      ],
      diagnostics: []
    },
    range: { preset: 'week', label: '最近 7 天' },
    sources: sources(),
    tokscaleVersion: '4.25.0',
    tokscalePath: '/opt/homebrew/bin/tokscale',
    warnings: [],
    diagnostics: [],
    generatedAt: Date.now(),
    timings: { graphMs: 10, workspaceMs: 12, totalMs: 30 }
  })
}

export function missingSnapshot(): UsageSnapshot {
  const snapshot = fixtureSnapshot()
  return {
    ...snapshot,
    agents: snapshot.agents.map((agent) =>
      agent.id === 'antigravity-extension'
        ? {
            ...agent,
            source: {
              exists: false,
              paths: agent.source.paths,
              detail: 'tokscale client: antigravity-extension；未找到可读取的 .db。'
            },
            status: 'missing',
            statusText: '未找到本地数据：tokscale client: antigravity-extension；未找到可读取的 .db。'
          }
        : agent
    )
  }
}
