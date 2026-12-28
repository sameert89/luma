import { expect, test } from '@playwright/test'

test('administrator sign-in, profile, administration and logout fit the viewport', async ({ page }) => {
  let authenticated = false
  const requests: string[] = []
  // The shared media fixture uses the explicit Testing-only authentication adapter.
  // Exercise the actual auth UI here; the server's token and recovery lifecycle
  // is independently verified by the AuthTests HTTP integration tests.
  await page.route('**/api/auth/**', async route => {
    const path = new URL(route.request().url()).pathname
    requests.push(path)
    if (path.endsWith('/profile'))
      return route.fulfill({
        json: { authenticated, setupRequired: false, username: authenticated ? 'admin' : null, anonymousRandom: false },
      })
    if (path.endsWith('/login')) {
      expect(route.request().postDataJSON()).toEqual({ username: 'admin', password: 'Password!1' })
      authenticated = true
    }
    if (path.endsWith('/logout')) authenticated = false
    return route.fulfill({ status: 204 })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'User profile' })).toHaveCount(0)
  await page.getByLabel('Username or email').fill('admin')
  await page.getByLabel('Password', { exact: true }).fill('Password!1')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const profile = page.getByRole('button', { name: 'User profile' })
  await expect(profile).toBeVisible()
  const box = await profile.boundingBox()
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  await profile.click()
  await expect(page.getByRole('dialog')).toContainText('admin')
  await page.getByRole('button', { name: 'Administration', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Change password' })).toBeVisible()
  await expect(page.getByLabel('Current password')).toBeVisible()
  await profile.click()
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(requests).toContain('/api/auth/logout')
})
