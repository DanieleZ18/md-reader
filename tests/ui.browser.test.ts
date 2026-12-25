import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { bindSidebarStorage, toggleSidebar, ui } from '../src/state/ui'

const USER_KEY = 'mdr.sidebarCollapsed'
const HARNESS_KEY = 'mdr.sidebarCollapsed.harness'

describe('sidebar state storage', () => {
  let userBefore: string | null = null

  beforeEach(() => {
    userBefore = localStorage.getItem(USER_KEY)
    localStorage.removeItem(HARNESS_KEY)
  })

  afterEach(() => {
    if (userBefore === null) localStorage.removeItem(USER_KEY)
    else localStorage.setItem(USER_KEY, userBefore)
    localStorage.removeItem(HARNESS_KEY)
    bindSidebarStorage(null)
  })

  test("a named session keeps its own state and leaves the user's alone", () => {
    localStorage.setItem(USER_KEY, '1')
    bindSidebarStorage('harness')
    // nothing stored for this session yet: expanded, whatever the user has
    expect(ui.get().sidebarCollapsed).toBe(false)
    toggleSidebar()
    expect(ui.get().sidebarCollapsed).toBe(true)
    expect(localStorage.getItem(HARNESS_KEY)).toBe('1')
    expect(localStorage.getItem(USER_KEY)).toBe('1')
    toggleSidebar()
    expect(localStorage.getItem(HARNESS_KEY)).toBe('0')
    expect(localStorage.getItem(USER_KEY)).toBe('1')

    // the next run of the same session finds its own value again
    localStorage.setItem(HARNESS_KEY, '1')
    bindSidebarStorage('harness')
    expect(ui.get().sidebarCollapsed).toBe(true)
  })

  test('session "off" reads and writes nothing', () => {
    localStorage.setItem(USER_KEY, '1')
    bindSidebarStorage('off')
    expect(ui.get().sidebarCollapsed).toBe(false)
    toggleSidebar()
    expect(ui.get().sidebarCollapsed).toBe(true)
    expect(localStorage.getItem(USER_KEY)).toBe('1')
    expect(localStorage.getItem('mdr.sidebarCollapsed.off')).toBeNull()
  })

  test('without a session name the user key is used', () => {
    localStorage.setItem(USER_KEY, '0')
    bindSidebarStorage(null)
    expect(ui.get().sidebarCollapsed).toBe(false)
    toggleSidebar()
    expect(localStorage.getItem(USER_KEY)).toBe('1')
  })
})

test('a message about lost text is marked, and the next one is not', () => {
  ui.set({ message: 'not saved', messageBad: true })
  ui.set({ findOpen: true })
  expect(ui.get().messageBad).toBe(true)
  ui.set({ message: 'copied' })
  expect(ui.get().messageBad).toBe(false)
  ui.set({ message: '', findOpen: false })
})
