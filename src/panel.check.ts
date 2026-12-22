import { defineCheck } from 'orca/testing'
import { fixturePulse, missingPulse } from './fixture.ts'

export default defineCheck({
  restoredModel: {
    theme: 'dark',
    requests: {
      'usage.resume': () => ({
        view: { range: '90d', model: true, cache: false, expanded: null, more: false, scrollY: 0 },
        pulse: fixturePulse(), history: false, stale: false
      })
    }
  },
  populatedDark: {
    theme: 'dark',
    requests: {
      'usage.resume': () => ({ view: null, pulse: null, history: false, stale: true }),
      'usage.remember': () => null,
      'usage.pulse': () => fixturePulse()
    }
  },
  populatedLight: {
    theme: 'light',
    requests: {
      'usage.resume': () => ({ view: null, pulse: null, history: false, stale: true }),
      'usage.remember': () => null,
      'usage.pulse': () => fixturePulse()
    }
  },
  missingAntigravity: {
    theme: 'dark',
    requests: {
      'usage.resume': () => ({ view: null, pulse: null, history: false, stale: true }),
      'usage.remember': () => null,
      'usage.pulse': () => missingPulse()
    }
  }
})
