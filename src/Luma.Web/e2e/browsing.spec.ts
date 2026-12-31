import { test, expect } from '@playwright/test'
import { openHeaderSearch, galleryAction, viewerAction, openFixtureDatabase } from './helpers'
import { copyFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Your libraries' })).toBeVisible()
  await expect(page.getByTestId('media-cell')).toHaveCount(0)
  const cover = page.getByRole('button', { name: 'Open Sample library', exact: true }).locator('img').first()
  await expect(cover).toBeVisible()
  await expect.poll(() => cover.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await page.screenshot({
    animations: 'disabled',
    path: `test-results/libraries-${test.info().project.name}.png`,
    fullPage: true,
  })
  await page.getByRole('button', { name: 'Open Sample library', exact: true }).click()
  await expect(page.getByTestId('media-cell').first()).toBeVisible()
  await expect(page.getByTestId('media-cell').first().locator('img')).toBeVisible()
  await expect
    .poll(() =>
      page
        .getByTestId('media-cell')
        .first()
        .locator('img')
        .evaluate(image => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0)
})

test('phone search is collapsed until clicked, groups actions on the right, and stays out of Settings', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Mobile header layout')
  await expect(page.getByRole('combobox', { name: 'Search media' })).toBeHidden()
  const header = page.locator('header').first()
  const initialHeight = (await header.boundingBox())!.height
  const open = page.getByRole('button', { name: 'Open search', exact: true })
  const filters = page.getByRole('button', { name: 'Filters', exact: true })
  const settings = page.getByRole('button', { name: 'User profile', exact: true })
  const a = (await open.boundingBox())!,
    b = (await filters.boundingBox())!,
    c = (await settings.boundingBox())!
  expect(a.y).toBe(b.y)
  expect(b.y).toBe(c.y)
  expect(b.x - a.x).toBeLessThan(60)
  expect(c.x - b.x).toBeLessThan(120)
  await open.click()
  await expect(page.getByRole('combobox', { name: 'Search media' })).toBeFocused()
  expect((await header.boundingBox())!.height).toBe(initialHeight)
  await expect(filters).toBeHidden()
  await expect(settings).toBeHidden()
  await page.getByRole('button', { name: 'Close search', exact: true }).click()
  await expect(page.getByRole('combobox', { name: 'Search media' })).toBeHidden()
  expect((await header.boundingBox())!.height).toBe(initialHeight)
  const search = await openHeaderSearch(page)
  await expect(search).toBeVisible()
  await search.fill('holiday')
  await expect
    .poll(async () => (await search.boundingBox())?.width ?? 0)
    .toBeGreaterThan(page.viewportSize()!.width * 0.6)
  await expect(page.getByRole('button', { name: /^Switch application,/ })).toBeHidden()
  await page.route('**/api/search/suggestions?**', route =>
    route.fulfill({
      json: [
        {
          kind: 'file',
          id: 1,
          label: 'A long holiday filename that should have room in the suggestions',
          detail: 'Photos / holiday',
        },
      ],
    }),
  )
  await search.fill('holiday width')
  const suggestions = page.getByRole('listbox', { name: 'Search suggestions' })
  await expect(suggestions).toBeVisible()
  const listBounds = (await suggestions.boundingBox())!
  expect(listBounds.width).toBeGreaterThan(page.viewportSize()!.width * 0.9)
  expect(listBounds.x).toBeGreaterThanOrEqual(0)
  expect(listBounds.x + listBounds.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  await page.getByRole('button', { name: 'Close search', exact: true }).click()
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await expect(nav.getByRole('button', { name: 'Search', exact: true })).toHaveCount(0)
  await expect(nav.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(0)
  await nav.getByRole('button', { name: 'Collections', exact: true }).click()
  await openHeaderSearch(page)
  await expect(search).toBeVisible()
  await page.getByRole('button', { name: 'Close search', exact: true }).click()
  await page.getByRole('button', { name: 'User profile', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('search')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toHaveCount(0)
})

test('previews distinct light and dark themes and scrolls settings clear of navigation', async ({ page }, testInfo) => {
  await page.getByRole('button', { name: 'User profile', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('region', { name: 'Theme settings' })
  const left = (selector: string) =>
    page
      .locator(selector)
      .evaluate(node => node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft))
  const contentLeft = await settings.getByRole('heading').evaluate(node => node.getBoundingClientRect().left)
  for (const selector of [
    '#settings-general > h2',
    '#settings-gallery > h2',
    '#settings-flick > p',
    '#settings-panels > h2',
  ]) {
    expect(await left(selector)).toBeCloseTo(contentLeft, 0)
  }
  for (const [name, theme] of [
    ['White', 'light'],
    ['Red & white', 'crimson'],
    ['Orange & black', 'ember'],
    ['Cinema red', 'cinema'],
    ['Midnight blue', 'midnight'],
    ['OLED black', 'oled'],
    ['Forest', 'forest'],
    ['Dark', 'obsidian'],
  ]) {
    const button = settings.getByRole('button', { name, exact: true })
    await button.scrollIntoViewIfNeeded()
    await button.click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ animations: 'disabled', path: `test-results/theme-${theme}-${testInfo.project.name}.png` })
    if (theme === 'cinema' || theme === 'midnight') {
      const navigation = page.getByRole('navigation', { name: 'Primary navigation' })
      await navigation.getByRole('button', { name: 'Library', exact: true }).click()
      await expect(page.getByTestId('media-cell').first()).toBeVisible()
      await page.screenshot({
        animations: 'disabled',
        path: `test-results/gallery-${theme}-${testInfo.project.name}.png`,
      })
      await page.getByRole('button', { name: 'User profile', exact: true }).click()
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
    }
  }
  const last = settings.getByRole('button', { name: 'Red & white', exact: true })
  await last.scrollIntoViewIfNeeded()
  if (testInfo.project.name === 'mobile') {
    const card = await last.boundingBox()
    const navigation = await page.getByRole('navigation', { name: 'Primary navigation' }).boundingBox()
    expect(card!.y + card!.height).toBeLessThanOrEqual(navigation!.y)
  }
})

test('cancelling preparation stops the busy indicator even with paused jobs', async ({ page }) => {
  let cancelled = false
  await page.route('**/api/indexing', route => route.fulfill({ json: { libraries: [{ id: 1, latestScanId: 901 }] } }))
  await page.route('**/api/scans/901', route =>
    route.fulfill({
      json: {
        id: 901,
        libraryId: 1,
        state: cancelled ? 'cancelled' : 'completed',
        discovered: 1500,
        ready: 1000,
        pending: 500,
        processing: 0,
        failed: 0,
      },
    }),
  )
  await page.route('**/api/tasks', route =>
    route.fulfill({
      json: cancelled
        ? []
        : [{ id: 'scan-901', kind: 'indexing', state: 'running', processed: 1000, pending: 500, failed: 0 }],
    }),
  )
  await page.route('**/api/tasks/scan-901/cancel', async route => {
    cancelled = true
    await route.fulfill({ status: 204 })
  })
  await page.getByRole('button', { name: /^Background jobs/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Background jobs' })
  await expect(dialog.getByRole('button', { name: 'Cancel Indexing' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel Indexing' }).click()
  await dialog.getByRole('button', { name: 'Stop indexing' }).click()
  await expect.poll(() => cancelled).toBe(true)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Background jobs', exact: true })).toBeVisible()
})

test('selection is visible and its full checkbox target can be tapped', async ({ page }) => {
  await (await galleryAction(page, 'Select media')).click()
  const checkbox = page.getByRole('checkbox').first()
  const bounds = await checkbox.boundingBox()
  expect(bounds!.width).toBeGreaterThanOrEqual(44)
  expect(bounds!.height).toBeGreaterThanOrEqual(44)
  await checkbox.click({ position: { x: 3, y: 3 } })
  await expect(checkbox).toBeChecked()
  await page.screenshot({ animations: 'disabled', path: `test-results/selection-${test.info().project.name}.png` })
  await (await galleryAction(page, 'Done selecting')).click()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
})

test('Collections favourites clear browse filters and keeps a persisted like across refresh and navigation', async ({
  page,
}) => {
  const item = page.getByTestId('media-cell').first().locator('button[data-media-id]')
  const id = await item.getAttribute('data-media-id')
  await item.click()
  const viewer = page.getByRole('dialog')
  const like = viewer.getByRole('button', { name: 'Like', exact: true })
  if ((await like.getAttribute('aria-pressed')) === 'true') {
    await like.click()
    await expect(like).toHaveAttribute('aria-pressed', 'false')
  }
  await like.click()
  await expect(like).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(viewer).toBeHidden()
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await nav.getByRole('button', { name: 'Collections', exact: true }).click()
  await page.getByRole('button', { name: 'Open favourites', exact: true }).click()
  await expect(page).not.toHaveURL(/folderId|libraryId/)
  const saved = page.locator(`button[data-media-id="${id}"]`)
  await expect(saved).toBeVisible()
  await (await galleryAction(page, 'Refresh collection')).click()
  await expect(saved).toBeVisible()
  await page.getByRole('button', { name: 'User profile', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await nav.getByRole('button', { name: 'Collections', exact: true }).click()
  await page.getByRole('button', { name: 'Open favourites', exact: true }).click()
  await expect(saved).toBeVisible()
  // Restore the fixture preference for subsequent tests.
  await page.request.put(`/api/media/${id}/preference`, { data: { preference: 'neutral' } })
})

test('dialog motion supports entering, exiting and reduced motion', async ({ page }) => {
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Filters and sorting' })
  await page.getByRole('dialog').locator('summary').getByText('Media', { exact: true }).click()
  await expect(dialog.getByRole('combobox', { name: 'Media type' })).toBeVisible()
  await expect(dialog.locator('[data-motion-panel]')).toHaveCSS('animation-duration', '0.18s')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeFocused()
  await expect(page.locator('.motion-overlay')).toHaveCount(0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  await expect(dialog.locator('[data-motion-panel]')).toHaveCSS('animation-name', 'none')
  await page.getByRole('dialog').locator('summary').getByText('Media', { exact: true }).click()
  await expect(dialog.getByRole('combobox', { name: 'Media type' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await page.getByTestId('media-cell').first().locator('button[data-media-id]').click()
  await expect(page.locator('.motion-media')).toHaveCSS('animation-name', 'none')
  await expect(page.getByRole('button', { name: 'Close viewer', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
})

test('opening an unindexed folder discovers its files and prepares previews without a library scan', async ({
  page,
}, testInfo) => {
  const fixture = path.resolve('../../.local/browser-fixture-v2')
  const relative = `On-demand-${testInfo.project.name}-${Date.now()}`
  await mkdir(path.join(fixture, 'media', relative), { recursive: true })
  await copyFile(path.join(fixture, 'cache', 'palette-1.jpg'), path.join(fixture, 'media', relative, 'new-photo.jpg'))
  const db = openFixtureDatabase(path.join(fixture, 'fixture.db'))
  let folderId: number
  try {
    const row = db
      .prepare(
        `INSERT INTO Folders(LibraryId,ParentId,RelativePath,PathKey,LastSeenScanId)
      VALUES(1,1,?,?,1) ON CONFLICT(LibraryId,PathKey) DO UPDATE SET DirectIndexedAt=NULL RETURNING Id`,
      )
      .get(relative, relative)!
    folderId = Number(row.Id)
    db.prepare('INSERT OR IGNORE INTO FolderAncestry VALUES(1,?)').run(folderId)
    db.prepare('INSERT OR IGNORE INTO FolderAncestry VALUES(?,?)').run(folderId, folderId)
  } finally {
    db.close()
  }
  let libraryScans = 0
  page.on('request', request => {
    if (request.method() === 'POST' && /\/api\/libraries\/\d+\/scans$/.test(request.url())) libraryScans++
  })
  await page.goto(`/?libraryId=1&folderId=${folderId}`)
  const cell = page
    .getByTestId('media-cell')
    .filter({ has: page.getByRole('button', { name: 'Open new-photo.jpg', exact: true }) })
  await expect(cell).toBeVisible({ timeout: 20000 })
  await expect(cell.locator('img')).toBeVisible({ timeout: 20000 })
  await expect
    .poll(() => cell.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0)
  await cell.getByRole('button', { name: 'Open new-photo.jpg', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('img')).toBeVisible()
  expect(libraryScans).toBe(0)
  await page.keyboard.press('Escape')
  await page.screenshot({ animations: 'disabled', path: `test-results/on-demand-${testInfo.project.name}.png` })
})

test('rescans from the folder menu after confirmation and shows progress in Background jobs', async ({
  page,
}, testInfo) => {
  let requested = false
  await page.route('**/api/folders/*/scans', async route => {
    requested = true
    await route.fulfill({ status: 202, json: { id: 900 } })
  })
  await page.route('**/api/indexing', async route => {
    if (!requested) return route.continue()
    await route.fulfill({
      json: { libraries: [{ id: 1, name: 'Sample library', latestScanId: 900 }], cachePressure: false },
    })
  })
  await page.route('**/api/scans/900', route =>
    route.fulfill({
      json: {
        id: 900,
        libraryId: 1,
        state: 'running',
        discovered: 1500,
        ready: 1000,
        pending: 500,
        processing: 0,
        failed: 0,
      },
    }),
  )
  await (await galleryAction(page, 'Rescan library')).click()
  const confirmation = page.getByRole('dialog', { name: 'Rescan library' })
  await expect(confirmation).toContainText('A large library may take a while.')
  expect(requested).toBe(false)
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  expect(requested).toBe(false)
  await page.getByRole('dialog').getByRole('button', { name: 'Rescan library', exact: true }).click()
  await confirmation.getByRole('button', { name: 'Start rescan' }).click()
  await expect(confirmation.getByRole('status')).toContainText('Added this scan to Background jobs.')
  expect(requested).toBe(true)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Background jobs/ }).click()
  await expect(page.getByRole('dialog', { name: 'Background jobs' })).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: `test-results/scanning-${testInfo.project.name}.png` })
})

test('browses cached media and returns focus to the last viewed item', async ({ page }) => {
  const errors: string[] = []
  const cacheFailures: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.url().includes('/cache/') && !response.ok())
      cacheFailures.push(`${response.status()} ${response.url()}`)
  })
  const scroller = page.getByTestId('gallery-scroll')
  await scroller.evaluate(element => {
    const grid = element.querySelector('[data-testid=gallery-grid]')!
    element.scrollTop += grid.getBoundingClientRect().top - element.getBoundingClientRect().top + 900
    element.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  await scroller.evaluate(element => {
    const viewport = element.getBoundingClientRect()
    const trigger = [...element.querySelectorAll<HTMLButtonElement>('button[data-media-id]')].find(button => {
      const rect = button.getBoundingClientRect()
      return rect.top >= viewport.top && rect.bottom <= viewport.bottom
    })
    if (!trigger) throw new Error('No fully visible media item')
    trigger.click()
  })
  const viewer = page.getByRole('dialog')
  await expect(viewer).toBeVisible()
  await expect(viewer.locator('img,video')).toBeVisible()
  await page.screenshot({
    animations: 'disabled',
    path: `test-results/viewer-${test.info().project.name}.png`,
    fullPage: true,
  })
  await (await viewerAction(page, 'Media details')).click()
  const details = page.getByRole('dialog', { name: 'Media details' })
  await expect(details.getByRole('heading', { level: 2, name: 'Tags', exact: true })).toBeVisible()
  const pathRow = details.locator('dl > div').filter({ has: page.getByText('Path', { exact: true }) })
  await expect(pathRow.locator('dd')).toHaveText(/^Sample library \/ .+\.jpg$/)
  await page.keyboard.press('Escape')
  const currentTitle = await viewer.locator('header').textContent()
  const next = await viewerAction(page, 'Next item')
  await expect(next).toBeEnabled()
  await next.click()
  await expect(viewer.locator('header')).not.toHaveText(currentTitle ?? '')
  await expect(viewer.locator('.motion-media')).toHaveAttribute('data-direction', 'next')
  await expect(viewer.locator('.motion-media')).toHaveCSS('animation-duration', '0.18s')
  await expect(viewer.locator('img,video')).toHaveCount(1)
  const lastTitle = (await viewer.locator('header').textContent())!.trim()
  await page.keyboard.press('Escape')
  await expect(viewer).toBeHidden()
  const lastViewed = page.getByRole('button', { name: `Open ${lastTitle}`, exact: true })
  await expect(lastViewed).toBeFocused()
  await expect(lastViewed).toBeInViewport()
  expect(errors).toEqual([])
  expect(cacheFailures).toEqual([])
  await page.screenshot({
    animations: 'disabled',
    path: `test-results/gallery-${test.info().project.name}.png`,
    fullPage: true,
  })
})

test('keeps the mobile filter sheet inside the viewport', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Mobile-specific layout check')
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Filters and sorting' })
  await expect(dialog).toBeVisible()
  await page.screenshot({
    animations: 'disabled',
    path: `test-results/filters-${testInfo.project.name}.png`,
    fullPage: true,
  })
  expect(
    await dialog.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= window.innerWidth && element.scrollWidth <= element.clientWidth
    }),
  ).toBe(true)
  await expect(dialog.getByRole('button', { name: 'Apply filters' })).toBeVisible()
})

test('keeps the virtualized gallery and retained summaries bounded', async ({ page }) => {
  const scroller = page.getByTestId('gallery-scroll')
  const grid = page.getByTestId('gallery-grid')
  let loadedPages = 1
  page.on('response', response => {
    const url = new URL(response.url())
    if (url.pathname === '/api/media' && url.searchParams.has('cursor') && response.ok()) loadedPages++
  })
  for (let pageNumber = 0; pageNumber < 8; pageNumber++) {
    const previous = loadedPages
    await scroller.evaluate(element => {
      element.scrollTop = element.scrollHeight
      element.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(() => loadedPages).toBeGreaterThan(previous)
  }
  expect(loadedPages).toBeGreaterThan(5)
  expect(await page.getByTestId('media-cell').count()).toBeLessThanOrEqual(80)
  expect(Number(await grid.getAttribute('data-retained-items'))).toBeLessThanOrEqual(300)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('searches and edits tags with keyboard-accessible controls', async ({ page }, testInfo) => {
  const search = await openHeaderSearch(page)
  await search.fill('holiday')
  await search.press('Enter')
  await expect(page).toHaveURL(/q=holiday/)
  await expect(page.getByTestId('media-cell').first()).toBeVisible()

  await (await galleryAction(page, 'Select media')).click()
  await page.getByRole('checkbox').first().check()
  await page.getByRole('button', { name: 'Edit tags' }).click()
  const editor = page.getByRole('dialog', { name: 'Tag 1 item', exact: true })
  await expect(editor).toBeVisible()
  await editor.getByRole('searchbox', { name: 'Find or create a tag' }).fill(`Browser ${testInfo.project.name}`)
  await editor.getByRole('button', { name: 'Apply to 1 item', exact: true }).click()
  await expect(editor.getByRole('status')).toHaveText('Tags saved.')
  await page.keyboard.press('Escape')
  await expect(editor).toBeHidden()
})

test('partial search keeps the suggested file in scope and exposes the query and exact file in filters', async ({
  page,
}) => {
  await page.goto('/?libraryId=1&folderId=2')
  const field = await openHeaderSearch(page)
  await field.fill('liday-0001')
  const match = page.getByRole('option', { name: /holiday-0001000.jpg/ })
  await expect(match).toBeVisible()
  await field.press('Enter')
  await expect(page.getByTestId('media-cell')).toHaveCount(1)
  const filters = page.getByRole('button', { name: 'Filters', exact: true })
  await filters.click()
  const sheet = page.getByRole('dialog', { name: 'Filters and sorting' })
  await expect(sheet.locator('details[open]')).toHaveCount(1)
  await expect(sheet.getByLabel('Search text')).toHaveValue('liday-0001')
  await expect(sheet.getByRole('button', { name: 'Remove folder Sample library / Trips' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Apply filters' }).click()
  await openHeaderSearch(page)
  await field.focus()
  await match.click()
  await expect(page).toHaveURL(/fileId=1000/)
  await page.getByRole('button', { name: 'Close viewer', exact: true }).click()
  await filters.click()
  await expect(sheet.getByRole('button', { name: 'Clear file filter' })).toContainText('holiday-0001000.jpg')
})

test('combines suggested folders and tags and keeps the scope on reload', async ({ page }) => {
  await page.goto('/?view=search')
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const sheet = page.getByRole('dialog', { name: 'Filters and sorting' })
  await expect(sheet.locator('details[open]')).toHaveCount(0)
  await sheet.locator('summary').getByText('Search and folders').click()
  const picker = sheet.getByLabel('Add a folder')
  await picker.focus()
  const trips = sheet.getByRole('button', { name: /Trips Sample library/ })
  await expect(trips).toBeVisible()
  const heading = sheet.getByRole('heading', { name: 'Filters and sorting' })
  if (test.info().project.name === 'mobile') await heading.tap()
  else await heading.click()
  await expect(trips).toHaveCount(0)
  await picker.click()
  await sheet.getByRole('button', { name: /Trips Sample library/ }).click()
  await sheet.locator('summary').getByText('Tags', { exact: true }).click()
  await sheet.getByLabel('Find a tag').focus()
  await sheet.getByRole('button', { name: 'Family', exact: true }).click()
  await sheet.getByRole('button', { name: 'Vacation', exact: true }).click()
  await sheet.getByRole('button', { name: 'OR · Any tag' }).click()
  await sheet.getByRole('button', { name: 'Apply filters' }).click()
  await expect(page).toHaveURL(/folders=2/)
  await expect(page).toHaveURL(/tagMode=any/)
  await page.reload()
  await expect(page.getByTestId('media-cell').first()).toBeVisible()
  await page.getByRole('button', { name: 'Remove folder Sample library / Trips' }).click()
  await expect(page).not.toHaveURL(/folders=/)
})

test('details view persists and keeps filenames, metadata and viewer actions available', async ({ page }) => {
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(0)
  const profile = page.getByRole('button', { name: 'User profile', exact: true })
  await expect(profile.locator('svg')).toBeVisible()
  await page.getByRole('button', { name: 'Details view', exact: true }).click()
  const row = page.getByTestId('media-cell').first()
  await expect(row).toBeVisible()
  const item = row.locator('button[data-media-id]')
  const name = (await item.getAttribute('aria-label'))!.replace(/^Open /, '')
  await expect(row.getByText(name, { exact: true })).toBeVisible()
  await expect(row.locator('[title]').first()).toHaveAttribute('title', name)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Thumbnail view', exact: true })).toBeVisible()
  await page.getByTestId('media-cell').first().locator('button[data-media-id]').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Thumbnail view', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Details view', exact: true })).toBeVisible()
})
