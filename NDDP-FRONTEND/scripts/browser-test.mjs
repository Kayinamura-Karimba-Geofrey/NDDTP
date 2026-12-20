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
    const errors = [];
    async function openPage() {
      const page = await browser.newPage({ baseURL });
      page.setDefaultTimeout(9000);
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
      return page;
    }
    const page = await openPage();
    const field = (name) => page.locator('[name="' + name + '"]');
    const button = (name) => page.getByRole('button', { name, exact: true }).first();
    const text = (value) => page.getByText(value, { exact: true }).first().waitFor();
    try {
      async function login(target, user) {
        await target.goto('/auth/login');
        await target.locator('[name=email]').fill(user.email);
        await target.locator('[name=password]').fill(DEMO_PASSWORD);
        await target.locator('form button[type=submit]').click();
        await target.waitForURL('**/dashboard');
        await target
          .getByText('Welcome, ' + user.firstName, { exact: true })
          .first()
          .waitFor();
      }
      await login(page, DEMO_USERS[0]);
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
      const employee = await openPage();
      await login(
        employee,
        DEMO_USERS.find((user) => user.roleCode === 'EMPLOYEE'),
      );
      for (const status of ['REJECTED', 'APPROVED']) {
        const reason = 'Browser request for ' + status;
        const comments = 'Reviewer decision ' + status;
        await employee.goto('/leave/new');
        await employee.locator('[name=leaveTypeId]').selectOption('lt1');
        for (const key of ['startDate', 'endDate'])
          await employee.locator('[name=' + key + ']').fill(day.toISOString().slice(0, 10));
        await employee.locator('[name=reason]').fill(reason);
        await employee.getByRole('button', { name: 'Submit request' }).click();
        const request = employee.locator('article').filter({ hasText: reason });
        await request.getByText('PENDING_APPROVAL').waitFor();
        await page.goto('/leave/approvals');
        const review = page.locator('article').filter({ hasText: reason });
        await review.getByText('Review request').click();
        await review.getByLabel('Decision').selectOption(status);
        await review.getByLabel('Comments').fill(comments);
        await review.getByRole('button', { name: 'Confirm decision' }).click();
        await review.waitFor({ state: 'detached' });
        await employee.reload();
        await request.getByText(status, { exact: true }).waitFor();
        await request.getByText(comments, { exact: true }).waitFor();
      }
      await page.goto('/calendar/events/new');
      await field('title').fill('Private appointment');
      const date = day.toISOString().slice(0, 10);
      await field('startAt').fill(date + 'T09:00');
      await field('endAt').fill(date + 'T10:00');
      await button('Save event').click();
      await page.getByText('Private appointment', { exact: true }).click();
      await field('endAt').waitFor();
      assert.equal(await field('startAt').inputValue(), date + 'T09:00');
      await field('endAt').fill(date + 'T11:00');
      await button('Save event').click();
      await page.getByText('Private appointment', { exact: true }).click();
      await field('endAt').waitFor();
      assert.equal(await field('endAt').inputValue(), date + 'T11:00');
      page.once('dialog', (dialog) => dialog.accept());
      await button('Cancel event').click();
      await text('No events scheduled.');
      assert.deepEqual(errors, []);
      console.log('Passed private calendar creation, rescheduling and cancellation');
      const courseTitle = 'Browser course ' + crypto.randomUUID().slice(0, 8);
      await page.goto('/training/courses');
      await field('code').fill('BR-' + crypto.randomUUID().slice(0, 8));
      await field('title').fill(courseTitle);
      await field('capacity').fill('1');
      await button('Add course').click();
      await page.locator('article').filter({ hasText: courseTitle }).waitFor();
      await employee.goto('/training/catalog');
      const offer = employee.locator('article').filter({ hasText: courseTitle });
      await offer.getByRole('button', { name: 'Enrol' }).click();
      await offer.getByRole('button', { name: 'Course full' }).waitFor();
      await page.goto('/training/enrollments');
      const roster = page.locator('article').filter({ hasText: courseTitle });
      await roster.getByLabel('Score').fill('91');
      await roster.getByRole('button', { name: 'Mark completed' }).click();
      await roster.getByText(/COMPLETED.*score 91/).waitFor();
      await employee.goto('/training/my-learning');
      await employee
        .locator('article')
        .filter({ hasText: courseTitle })
        .getByText(/COMPLETED/)
        .waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed training course creation, enrolment, seat limit and completion');
      console.log(
        'Browser passed login, directory, authorization, audit, sessions, personnel create/edit, inbox delivery and leave cancellation, rejection and approval',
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
