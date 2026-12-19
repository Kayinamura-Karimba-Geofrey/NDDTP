import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { resolve } from 'node:path';
import { DEMO_USERS, DEMO_PASSWORD } from '../../NDDP-BACKEND/shared-seeds/demo-users.ts';
import assert from 'node:assert/strict';

export async function verifyBrowser(gateway, served = false) {
  const server = served
    ? null
    : await preview({
        configFile: false,
        root: resolve(import.meta.dirname, '..'),
        preview: {
          host: '127.0.0.1',
          port: 0,
          proxy: { '/api': { target: gateway, changeOrigin: true } },
        },
      });
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      headless: true,
      chromiumSandbox: true,
    });
    const baseURL = server ? 'http://127.0.0.1:' + server.httpServer.address().port : gateway;
    const page = await browser.newPage({ baseURL });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', (response) => {
      if (response.status() >= 400 && response.url().includes('/api/'))
        errors.push(new URL(response.url()).pathname + ' ' + response.status());
    });
    await page.route('**/*', (route) =>
      route
        .request()
        .url()
        .startsWith(baseURL + '/')
        ? route.continue()
        : route.abort(),
    );
    const field = (name) => page.locator('[name="' + name + '"]');
    const button = (name) => page.getByRole('button', { name, exact: true }).first();
    const text = (value) => page.getByText(value, { exact: true }).first().waitFor();
    try {
      await page.goto('/auth/login');
      await field('email').fill(DEMO_USERS[0].email);
      await field('password').fill(DEMO_PASSWORD);
      await page.locator('form button[type=submit]').click();
      await page.waitForURL('**/dashboard');
      await text('Welcome, ' + DEMO_USERS[0].firstName);
      for (const [path, value] of [
        ['users/list', DEMO_USERS[0].email],
        ['administration/roles', 'SUPER_ADMIN'],
        ['audit/logs', 'auth.user.login.success'],
        ['auth/sessions', 'Current'],
      ]) {
        await page.goto('/' + path);
        await text(value);
      }
      await page.goto('/personnel/new');
      for (const [key, value] of Object.entries({
        firstName: 'Browser',
        lastName: 'Integration',
        employeeNumber: 'E-TEST',
        serviceNumber: 'S-TEST',
      }))
        await field(key).fill(value);
      await button('Save').click();
      await text('S-TEST');
      await page.getByRole('row').filter({ hasText: 'S-TEST' }).getByText('View').click();
      await page.getByText('Edit record').click();
      await field('rank').fill('Captain');
      await button('Save').click();
      await text('Captain');
      await text('UPDATED');
      await page.goto('/notifications/broadcast');
      await button('Create').click();
      await field('title').fill('Browser test');
      await field('body').fill('Inbox delivery check');
      await page
        .getByRole('button', { name: /RDF-00001/ })
        .first()
        .click();
      await button('Review').click();
      await button('Confirm and send').click();
      await text('Browser test');
      await page.goto('/notifications/my');
      await text('Inbox delivery check');
      await page
        .getByRole('row')
        .filter({ hasText: 'Inbox delivery check' })
        .getByRole('button', { name: 'Mark read' })
        .click();
      await page.getByRole('cell', { name: 'Read', exact: true }).first().waitFor();
      await page.goto('/leave/new');
      const day = new Date(Date.now() + 14 * 86400000);
      while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
      for (const key of ['startDate', 'endDate'])
        await field(key).fill(day.toISOString().slice(0, 10));
      await button('Submit request').click();
      await text('PENDING_APPROVAL');
      await page.getByText('Cancel request', { exact: true }).first().click();
      await button('Confirm cancellation').click();
      await text('CANCELLED');
      assert.deepEqual(errors, []);
      console.log(
        'Browser passed login, directory, authorization, audit, sessions, personnel create/edit and inbox delivery',
      );
    } catch (error) {
      console.error(page.url(), errors, (await page.locator('body').innerText()).slice(-480));
      throw error;
    }
  } finally {
    await browser?.close();
    await server?.close();
  }
}
