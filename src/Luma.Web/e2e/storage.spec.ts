import { test, expect } from '@playwright/test'

test('storage opens a file, reveals its parent and restores the ranking', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Storage', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Largest folders' })).toBeVisible()
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Largest files' })).toBeVisible()
  const more = page.getByRole('button', { name: 'Show more', exact: true })
  await more.click()
  const action = page.getByRole('button', { name: /^Actions for / }).first()
  const name = (await action.getAttribute('aria-label'))!.slice('Actions for '.length)
  await page.getByRole('button', { name, exact: true }).last().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await action.click()
  await page.getByRole('button', { name: 'Show in folder', exact: true }).click()
  await expect(page.getByTestId('media-cell').first()).toBeVisible()
  const marker = page.getByTestId('located-media')
  await expect(marker).toBeVisible()
  const grid = page.getByTestId('gallery-scroll')
  const original = await grid.evaluate(el => el.scrollTop)
  await grid.evaluate(el => {
    el.scrollTop = el.scrollTop > el.scrollHeight / 2 ? 0 : el.scrollHeight
  })
  await expect(marker).toHaveCount(0)
  await grid.evaluate((el, offset) => {
    el.scrollTop = offset
  }, original)
  await expect(marker).toBeVisible()
  await page.getByRole('button', { name: 'Back to Storage' }).click()
  await expect(page.getByRole('button', { name: 'Show less' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Duplicates' })).toBeAttached()
})

test('duplicate review protects the chosen copy and submits only the extras', async ({ page }) => {
  const requests: unknown[] = []
  let completed = false
  await page.route('**/api/files/capabilities', route =>
    route.fulfill({ json: { accessConfigured: true, libraries: [{ libraryId: 1, writable: true }] } }),
  )
  await page.route('**/api/storage/duplicates?*', route =>
    route.fulfill({
      json: completed
        ? []
        : [
            {
              hash: 'ABC',
              count: 2,
              extraBytes: 500,
              copies: ['One.jpg', 'Trips/Two.jpg'].map((relativePath, i) => ({
                id: i + 1,
                folderId: 1,
                relativePath,
                sizeBytes: 500,
                sourceRevision: 1,
              })),
            },
          ],
    }),
  )
  await page.route('**/api/storage/cleanup-status?*', route =>
    route.fulfill({
      json: requests.length ? [{ id: 'queued', source: 'One.jpg', state: completed ? 'completed' : 'queued' }] : [],
    }),
  )
  await page.route('**/api/storage/cleanup-batch', route => {
    requests.push(...route.request().postDataJSON())
    return route.fulfill({ json: [{ removeId: 1, operationId: 'queued', error: null }] })
  })
  await page.goto('/gallery/storage')
  await page.getByRole('button', { name: 'Keep Trips/Two.jpg' }).click()
  await expect(page.getByRole('checkbox', { name: /Trips\/Two/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Select extras in this group' }).click()
  await page.getByRole('button', { name: 'Review cleanup' }).click()
  await expect(page.getByRole('dialog')).toContainText('Trips/Two.jpg')
  await expect(page.getByRole('dialog')).toContainText('Will remove')
  await page.getByRole('button', { name: 'Move to recycle bin' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(requests).toEqual([{ libraryId: 1, removeId: 1, keepId: 2, hash: 'ABC', permanent: false }])
  await expect(page.getByText('Removal queued', { exact: true })).toBeVisible()
  completed = true
  await expect(page.getByText(/1 completed/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'One.jpg', exact: true })).toHaveCount(0)
})

test('Others reports bytes without offering playback, navigation or cleanup', async ({ page }) => {
  await page.route('**/api/storage?*', route =>
    route.fulfill({
      json: {
        items: [{ id: -1, folderId: 1, name: 'Notes.txt', kind: 'other', bytes: 4096 }],
        total: 4096,
        scanned: true,
        more: false,
      },
    }),
  )
  await page.goto('/gallery/storage')
  await page.getByRole('button', { name: 'Others', exact: true }).click()
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await expect(page.getByText('Notes.txt')).toBeVisible()
  await expect(page.getByRole('button', { name: /Notes.txt/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Scan library' })).toHaveCount(0)
})

test('folder ranking drills into Storage and limits Files to the selected subtree', async ({ page }) => {
  await page.goto('/gallery/storage')
  await page.getByRole('button', { name: 'Trips', exact: true }).click()
  await expect(page).toHaveURL(/folderId=2/)
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Actions for Trips\// }).first()).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Largest folders' })).toBeVisible()
})

test('Flick crosses folder boundaries and shows the group when resuming a feed', async ({ page }) => {
  // The player fixtures move some of the last seeded files into Trips.
  const root = await page.request.get('/api/media?libraryId=1&folderId=1&sort=name&order=desc&limit=1')
  expect(root.ok()).toBe(true)
  const last = (await root.json()).items[0].id
  await page.goto(`/flick?view=reels&libraryId=1&groupBy=folder&sort=name&order=asc&media=${last}`)
  const region = page.getByRole('region', { name: 'Flick', exact: true })
  await expect(region.getByText('Sample library', { exact: true })).toBeVisible()
  await region.getByRole('button', { name: 'Flick menu' }).click()
  await region.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(region.getByText('Sample library / Trips', { exact: true })).toBeVisible()
  await region.getByRole('button', { name: 'Previous', exact: true }).click()
  await expect(region.getByText('Sample library', { exact: true })).toBeVisible()
})

test('returning from Storage restores the gallery folder scope', async ({ page }) => {
  await page.goto('/gallery?libraryId=1&folderId=2')
  await expect(page).toHaveURL(/folderId=2/)
  await page.getByRole('button', { name: 'Storage', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Largest folders' })).toBeVisible()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(page).toHaveURL(/libraryId=1/)
  await expect(page).toHaveURL(/folderId=2/)
  await expect(page.getByRole('heading', { name: 'Trips', exact: true })).toBeVisible()
})
