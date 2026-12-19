import type { UsageRangeInput, UsageSnapshot } from './usage.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Reads (and optionally refreshes) the local tokscale snapshot. */
    'usage.get': {
      input: { range?: UsageRangeInput; refresh?: boolean }
      output: UsageSnapshot
    }
  }
  interface PluginPanelEvents {
    /** Posted after the status-bar refresh command finishes. */
    'usage.changed': { snapshot: UsageSnapshot }
  }
}
