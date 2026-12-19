import { defineCheck } from 'orca/testing'
import { fixturePulse, missingPulse } from './fixture.ts'

export default defineCheck({
  populatedDark: {
    theme: 'dark',
    requests: {
      'usage.pulse': () => fixturePulse()
    }
  },
  populatedLight: {
    theme: 'light',
    requests: {
      'usage.pulse': () => fixturePulse()
    }
  },
  missingAntigravity: {
    theme: 'dark',
    requests: {
      'usage.pulse': () => missingPulse()
    }
  }
})
