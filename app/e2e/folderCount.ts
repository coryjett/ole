import { expect, type Page } from '@playwright/test'

export function expectFolderCount(page: Page, name: string, count: number) {
  return expect.poll(() => page.evaluate(async name =>
    (await window.yogurt.folders.list()).find(folder => folder.name === name)?.count, name)).toBe(count)
}
