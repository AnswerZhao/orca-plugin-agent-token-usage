import type { PulseData, UsageRangeInput, UsageSnapshot } from './usage.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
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
