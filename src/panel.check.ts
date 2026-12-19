import { defineCheck } from 'orca/testing'
import { fixtureSnapshot, missingSnapshot } from './fixture.ts'

export default defineCheck({
  populated: {
    requests: {
      'usage.get': () => fixtureSnapshot()
    }
  },
  missingAntigravity: {
    requests: {
      'usage.get': () => missingSnapshot()
    }
  }
})
