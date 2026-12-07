// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { setupCounter } from './counter.js'

describe('setupCounter', () => {
  it('starts at 0', () => {
    const button = document.createElement('button')
    setupCounter(button)
    expect(button.textContent).toBe('Count is 0')
  })

  it('counts clicks', () => {
    const button = document.createElement('button')
    setupCounter(button)
    button.click()
    button.click()
    expect(button.textContent).toBe('Count is 2')
  })
})
