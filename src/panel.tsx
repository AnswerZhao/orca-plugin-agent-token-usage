import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Grid,
  Heading,
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  type OrcaNode,
  type PanelContext
} from 'orca'
import {
  addCounts,
  AGENTS,
  emptyCounts,
  type AgentId,
  type PeriodUsageRow,
  type ProjectUsageRow,
  type RangePreset,
  type TokenCounts,
  type UsageSnapshot
} from './usage.ts'

const snapshotAtom = atom<UsageSnapshot | null>('usage.snapshot', null)
const loadingAtom = atom('usage.loading', true)
const errorAtom = atom<string | null>('usage.error', null)
const rangeAtom = atom<RangePreset>('usage.range', 'week', { persist: 'plugin' })
const agentAtom = atom<AgentId | 'all'>('usage.agent', 'all', { persist: 'plugin' })
const periodModeAtom = atom<'day' | 'week'>('usage.periodMode', 'day', { persist: 'plugin' })

let requestSequence = 0

const exactFormat = new Intl.NumberFormat('zh-CN')
const compactFormat = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

function exact(value: number): string {
  return exactFormat.format(value)
}

function compact(value: number): string {
  return compactFormat.format(value)
}

const rangeOptions = [
  { value: 'today', label: '今天' },
  { value: 'week', label: '最近 7 天' },
  { value: 'month', label: '本月' },
  { value: 'all', label: '全部' }
]

const agentOptions = [
  { value: 'all', label: '全部 Agent' },
  ...AGENTS.map((agent) => ({ value: agent.id, label: agent.label }))
]

async function load(range: RangePreset, refresh: boolean): Promise<void> {
  const sequence = ++requestSequence
  set(loadingAtom, true)
  set(errorAtom, null)
  try {
    const answer = await plugin.request(
      'usage.get',
      { range: { preset: range }, refresh },
      { timeoutMs: 120_000 }
    )
    if (sequence !== requestSequence) return
    set(snapshotAtom, answer)
  } catch (error) {
    if (sequence !== requestSequence) return
    set(errorAtom, error instanceof Error ? error.message : String(error))
  } finally {
    if (sequence === requestSequence) set(loadingAtom, false)
  }
}

function changeRange(value: string): void {
  const range = value as RangePreset
  set(rangeAtom, range)
  void load(range, false)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('usage.changed', (payload) => {
      if (payload.snapshot.range.preset === read(rangeAtom)) {
        set(snapshotAtom, payload.snapshot)
        set(errorAtom, null)
      }
    })
  )
  void load(read(rangeAtom), false)
}

function metricItems(counts: TokenCounts) {
  return [
    { label: '总计', value: exact(counts.total), tone: 'accent' as const },
    { label: '输入', value: exact(counts.input) },
    { label: '输出', value: exact(counts.output) },
    { label: 'Cache read', value: exact(counts.cacheRead) },
    { label: 'Cache write', value: exact(counts.cacheWrite) },
    { label: 'Reasoning', value: exact(counts.reasoning) },
    { label: '消息', value: exact(counts.messages) }
  ]
}

function warningBlocks(snapshot: UsageSnapshot): OrcaNode {
  const warnings = [...snapshot.warnings, ...snapshot.diagnostics]
  if (warnings.length === 0) return null
  return (
    <Callout tone="warning" title="数据完整性提醒" icon="warning">
      <Stack gap="xs">
        {warnings.slice(0, 6).map((warning) => (
          <Text size="xs">{warning}</Text>
        ))}
      </Stack>
    </Callout>
  )
}

function renderOverview(snapshot: UsageSnapshot, filter: AgentId | 'all'): OrcaNode {
  const agents = snapshot.agents.filter((agent) => agentMatches(filter, agent.id))
  const total = filter === 'all' ? snapshot.overall : emptyCounts()
  if (filter !== 'all') {
    for (const agent of agents) addCounts(total, agent.counts)
  }
  const scope = filter === 'all' ? `${snapshot.agents.length} 个来源合计` : `${agents[0]?.label ?? '所选来源'} 合计`
  return (
    <Stack gap="md">
      <Card title="总量" description={`${snapshot.range.label}，${scope}`}>
        <KeyValue items={metricItems(total)} />
      </Card>
      <Grid columns={1} gap="sm">
        {agents.map((agent) => (
          <Card title={agent.label} description={agent.source.detail}>
            <Stack gap="sm">
              {agent.status === 'ok' ? null : (
                <Callout tone={agent.status === 'missing' ? 'danger' : 'warning'}>
                  <Text size="xs">{agent.statusText}</Text>
                </Callout>
              )}
              <KeyValue items={metricItems(agent.counts)} />
            </Stack>
          </Card>
        ))}
      </Grid>
      {warningBlocks(snapshot)}
    </Stack>
  )
}

const tokenTableColumns = [
  { key: 'input', label: '输入', align: 'end' as const, width: 'xs' as const },
  { key: 'output', label: '输出', align: 'end' as const, width: 'xs' as const },
  { key: 'cacheRead', label: 'Cache R', align: 'end' as const, width: 'xs' as const },
  { key: 'cacheWrite', label: 'Cache W', align: 'end' as const, width: 'xs' as const },
  { key: 'reasoning', label: 'Reason', align: 'end' as const, width: 'xs' as const },
  { key: 'total', label: '总计', align: 'end' as const, width: 'xs' as const }
]

function tokenCells(counts: TokenCounts) {
  return {
    input: compact(counts.input),
    output: compact(counts.output),
    cacheRead: compact(counts.cacheRead),
    cacheWrite: compact(counts.cacheWrite),
    reasoning: compact(counts.reasoning),
    total: compact(counts.total)
  }
}

function agentMatches(filter: AgentId | 'all', client: AgentId): boolean {
  return filter === 'all' || filter === client
}

function renderModels(snapshot: UsageSnapshot, filter: AgentId | 'all'): OrcaNode {
  const rows = snapshot.models.filter((row) => agentMatches(filter, row.agent))
  return (
    <Table
      label="按模型统计"
      columns={[
        { key: 'model', label: '模型', minWidth: 'auto' },
        { key: 'agent', label: 'Agent', width: 'sm' },
        ...tokenTableColumns
      ]}
      rows={rows.map((row) => ({
        key: row.key,
        cells: {
          model: row.model,
          agent: row.agentLabel,
          ...tokenCells(row.counts)
        }
      }))}
      emptyText="此时间范围没有模型记录"
      maxHeight="lg"
    />
  )
}

function periodRows(rows: PeriodUsageRow[], filter: AgentId | 'all') {
  return rows.filter((row) => agentMatches(filter, row.agent)).map((row) => ({
    key: row.key,
    cells: {
      period: row.period,
      agent: row.agentLabel,
      ...tokenCells(row.counts)
    }
  }))
}

function renderPeriods(snapshot: UsageSnapshot, filter: AgentId | 'all'): OrcaNode {
  const mode = read(periodModeAtom)
  const rows = mode === 'day' ? snapshot.days : snapshot.weeks
  return (
    <Stack gap="sm">
      <Select
        label="粒度"
        value={mode}
        options={[
          { value: 'day', label: '按日' },
          { value: 'week', label: '按周' }
        ]}
        onChange={(value) => set(periodModeAtom, value as 'day' | 'week')}
      />
      <Table
        label="按时间统计"
        columns={[
          { key: 'period', label: mode === 'day' ? '日期' : '周', width: 'sm' },
          { key: 'agent', label: 'Agent', width: 'sm' },
          ...tokenTableColumns
        ]}
        rows={periodRows(rows, filter)}
        emptyText="此时间范围没有记录"
        maxHeight="lg"
      />
    </Stack>
  )
}

function projectRows(rows: ProjectUsageRow[], filter: AgentId | 'all') {
  return rows.filter((row) => agentMatches(filter, row.agent)).slice(0, 200).map((row) => ({
    key: row.key,
    cells: {
      project: row.workspaceLabel,
      agent: row.agentLabel,
      ...tokenCells(row.counts)
    }
  }))
}

function renderProjects(snapshot: UsageSnapshot, filter: AgentId | 'all'): OrcaNode {
  return (
    <Stack gap="sm">
      <Text muted size="xs">
        来自 tokscale 的 workspace,model 分组；同名目录会按 tokscale 的 label 显示。
      </Text>
      <Table
        label="按项目统计"
        columns={[
          { key: 'project', label: '项目', minWidth: 'auto' },
          { key: 'agent', label: 'Agent', width: 'sm' },
          ...tokenTableColumns
        ]}
        rows={projectRows(snapshot.projects, filter)}
        emptyText="tokscale 没有可归因到项目的记录"
        maxHeight="lg"
      />
    </Stack>
  )
}

function renderSources(snapshot: UsageSnapshot): OrcaNode {
  return (
    <Stack gap="sm">
      {snapshot.agents.map((agent) => (
        <Card
          title={agent.label}
          description={`tokscale clients: ${agent.tokscaleClients.join(' + ')} · ${agent.source.exists ? '数据源存在' : '数据源缺失'}`}
        >
          <Stack gap="xs">
            <Text size="xs">{agent.statusText}</Text>
            {agent.source.paths.map((path) => (
              <Text size="xs" muted truncate>
                {path}
              </Text>
            ))}
          </Stack>
        </Card>
      ))}
      {warningBlocks(snapshot)}
    </Stack>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const loading = read(loadingAtom)
  const error = read(errorAtom)
  const range = read(rangeAtom)
  const agentFilter = read(agentAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Token 用量</Heading>
        <Button
          icon="refresh"
          size="sm"
          disabled={loading}
          onPress={() => void load(range, true)}
        >
          刷新
        </Button>
      </Row>
      <Row gap="sm" wrap>
        <Select label="范围" value={range} options={rangeOptions} onChange={changeRange} />
        <Select
          label="Agent"
          value={agentFilter}
          options={agentOptions}
          onChange={(value) => set(agentAtom, value as AgentId | 'all')}
        />
      </Row>
      {snapshot ? (
        <Text muted size="xs">
          tokscale {snapshot.tokscaleVersion} · {snapshot.range.label} · 更新于{' '}
          <RelativeTime at={snapshot.generatedAt} format="short" />
        </Text>
      ) : null}
      {error ? (
        <Callout tone="danger" title="读取失败" icon="error">
          <Text size="xs">{error}</Text>
        </Callout>
      ) : null}
      {loading ? (
        <Row gap="sm" align="center">
          <Spinner label="正在读取 tokscale" labelHidden />
          <Text muted size="sm">
            正在读取本地 tokscale 数据，首次扫描可能需要十几秒…
          </Text>
        </Row>
      ) : null}
      {snapshot ? (
        <Tabs label="Token 用量视图" defaultValue="overview">
          <Tab value="overview" label="总览">
            {renderOverview(snapshot, agentFilter)}
          </Tab>
          <Tab value="models" label="模型">
            {renderModels(snapshot, agentFilter)}
          </Tab>
          <Tab value="periods" label="日 / 周">
            {renderPeriods(snapshot, agentFilter)}
          </Tab>
          <Tab value="projects" label="项目">
            {renderProjects(snapshot, agentFilter)}
          </Tab>
          <Tab value="sources" label="来源">
            {renderSources(snapshot)}
          </Tab>
        </Tabs>
      ) : loading ? null : (
        <EmptyState
          icon="bar-chart-3"
          title="还没有数据"
          description="插件会通过本机 tokscale CLI 读取本机 coding agent 的 token 用量。"
        />
      )}
      <Text muted size="xs">
        只统计 token；不读取或显示价格。全部数据留在本机。
        {snapshot ? <Badge tone="neutral">本地</Badge> : null}
      </Text>
    </Stack>
  )
}
