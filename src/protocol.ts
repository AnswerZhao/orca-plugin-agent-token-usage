import type { PulseData, UsageRangeInput, UsageSnapshot } from './usage.ts'

export type PanelSnapshot = Pick<PulseData, 'generatedAt' | 'dates' | 'daily' | 'hourly' | 'modelSamples'> & {
  agents: Pick<PulseData['agents'][number], 'id' | 'name' | 'status' | 'statusText'>[]
}

export type PanelView = {
  range: 'today' | '7d' | '30d' | '90d' | 'all'
  cache: boolean
  model: boolean
  expanded: string | null
  more: boolean
  scrollY: number
  lang?: 'zh' | 'en'
}

declare module 'orca' {
  interface PluginRequests {
    'usage.remember': { input: PanelView; output: null }
    'usage.resume': {
      input: Record<string, never>
      output: { view: PanelView | null; pulse: PanelSnapshot | null; history: boolean; stale: boolean }
    }
    /** Reads (and optionally refreshes) the local tokscale snapshot used for comparison. */
    'usage.get': {
      input: { range?: UsageRangeInput; refresh?: boolean }
      output: UsageSnapshot
    }
    /** Reads (and optionally refreshes) recent or all-time Pulse data. */
    'usage.pulse': {
      input: { refresh?: boolean; history?: boolean }
      output: PulseData
    }
  }
  interface PluginPanelEvents {
    /** Posted after the status-bar refresh command finishes. */
    'usage.changed': { pulse: PulseData }
  }
}
