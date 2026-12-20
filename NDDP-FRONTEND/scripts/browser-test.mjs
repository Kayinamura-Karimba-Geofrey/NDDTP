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
      const cycleName = 'Browser cycle ' + crypto.randomUUID().slice(0, 8);
      const today = day.toISOString().slice(0, 10);
      await page.goto('/performance/review-cycles');
      await field('name').fill(cycleName);
      await field('startDate').fill(today);
      await field('endDate').fill(today);
      await button('Open cycle').click();
      await page.locator('article').filter({ hasText: cycleName }).getByText('OPEN').waitFor();
      const objective = 'Browser objective ' + crypto.randomUUID().slice(0, 8);
      const field2 = (name) => employee.locator('[name="' + name + '"]');
      await employee.goto('/performance/objectives');
      await field2('title').fill(objective);
      await field2('dueDate').fill(today);
      await employee.getByRole('button', { name: 'Add objective', exact: true }).click();
      const goal = employee.locator('article').filter({ hasText: objective });
      await goal.getByLabel('Progress').fill('100');
      await goal.getByRole('button', { name: 'Update progress' }).click();
      await goal.getByText(/COMPLETED · 100%/).waitFor();
      const selfReview = 'Browser self review ' + crypto.randomUUID().slice(0, 8);
      await employee.goto('/performance/reviews');
      await field2('cycleId').selectOption({ label: cycleName });
      await field2('selfAssessment').fill(selfReview);
      await field2('selfRating').selectOption('4');
      await employee.getByRole('button', { name: 'Submit self-assessment' }).click();
      const mine = employee.locator('article').filter({ hasText: selfReview });
      await mine.getByText('PENDING_REVIEW').waitFor();
      await page.goto('/performance/approvals');
      const pending = page.locator('article').filter({ hasText: selfReview });
      await pending.getByText('Objectives', { exact: true }).click();
      await pending.getByText(new RegExp(objective + '.*COMPLETED')).waitFor();
      await pending.locator('[name="rating"]').selectOption('5');
      await pending.locator('[name="comments"]').fill('Browser reviewer comment');
      await pending.getByRole('button', { name: 'Complete review' }).click();
      await pending.waitFor({ state: 'detached' });
      await employee.reload();
      await mine.getByText('Browser reviewer comment').waitFor();
      await mine.getByText(/Rating: 5 · Outstanding/).waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed performance cycle, objective progress, self-assessment and review');
      const jobTitle = 'Browser vacancy ' + crypto.randomUUID().slice(0, 8);
      const closing = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
      await page.goto('/recruitment/vacancies');
      await field('title').fill(jobTitle);
      await field('department').fill('IT');
      await field('location').fill('Kigali');
      await field('closingDate').fill(closing);
      await button('Post vacancy').click();
      await page
        .locator('article')
        .filter({ hasText: jobTitle })
        .getByText(/OPEN · 0 hired/)
        .waitFor();
      await employee.goto('/recruitment/dashboard');
      const job = employee.locator('article').filter({ hasText: jobTitle });
      await job.getByText('Apply', { exact: true }).click();
      await job.locator('[name="coverNote"]').fill('Browser cover note');
      await job.getByRole('button', { name: 'Submit application' }).click();
      await job.getByText('You have applied.').waitFor();
      const mineApp = employee
        .locator('article')
        .filter({ hasText: jobTitle })
        .filter({ hasText: 'INTERNAL' });
      await mineApp.getByText(/APPLIED/).waitFor();
      await page.goto('/recruitment/applications');
      const candidateCard = page
        .locator('article')
        .filter({ hasText: jobTitle })
        .filter({ hasText: 'Browser cover note' });
      for (const step of ['SCREENING', 'INTERVIEW', 'OFFER', 'HIRED']) {
        await candidateCard.getByLabel('Next stage').selectOption(step);
        await candidateCard.getByRole('button', { name: 'Update stage' }).click();
        await candidateCard.getByText(new RegExp('^' + step + ' ·')).waitFor();
      }
      await page.goto('/recruitment/vacancies');
      await page
        .locator('article')
        .filter({ hasText: jobTitle })
        .getByText(/FILLED · 1 hired/)
        .waitFor();
      await employee.reload();
      await mineApp.getByText(/^HIRED ·/).waitFor();
      await mineApp.getByText('History', { exact: true }).click();
      await mineApp.locator('li').filter({ hasText: 'HIRED' }).waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed recruitment vacancy, application, pipeline stages and hiring');
      const fundName = 'Browser fund ' + crypto.randomUUID().slice(0, 8);
      await page.goto('/welfare/programs');
      const fundForm = page.locator('form').filter({ hasText: 'Add program' });
      const fundField = (name) => fundForm.locator('[name="' + name + '"]');
      await fundField('code').fill('BF-' + crypto.randomUUID().slice(0, 8));
      await fundField('name').fill(fundName);
      await fundField('budget').fill('100000');
      await fundField('maxAward').fill('50000');
      await button('Add program').click();
      const fundCard = page.locator('article').filter({ hasText: fundName });
      await fundCard.getByText(/remaining/).waitFor();
      const reason = 'Browser welfare reason ' + crypto.randomUUID().slice(0, 8);
      await employee.goto('/welfare/dashboard');
      const fundOption = employee
        .locator('[name="programId"] option')
        .filter({ hasText: fundName });
      await employee
        .locator('[name="programId"]')
        .selectOption(await fundOption.getAttribute('value'));
      await employee.locator('[name="amount"]').fill('40000');
      await employee.locator('[name="reason"]').fill(reason);
      await employee.getByRole('button', { name: 'Submit request' }).click();
      const plea = employee.locator('article').filter({ hasText: reason });
      await plea.getByText(/^PENDING ·/).waitFor();
      await page.goto('/welfare/approvals');
      const review = page.locator('article').filter({ hasText: reason });
      await review.getByLabel('Decision').selectOption('APPROVED');
      await review.getByLabel('Approved amount').fill('30000');
      await review.getByLabel('Comments').fill('Browser partial award');
      await review.getByRole('button', { name: 'Confirm decision' }).click();
      await review.waitFor({ state: 'detached' });
      await page.goto('/welfare/applications');
      const ledger = page.locator('article').filter({ hasText: reason });
      await ledger.getByRole('button', { name: 'Mark paid' }).click();
      await ledger.getByText(/^PAID ·/).waitFor();
      await employee.reload();
      await plea.getByText(/^PAID ·.*approved/).waitFor();
      await plea.getByText('Comments: Browser partial award').waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed welfare program, request, partial approval and payment');
      const tag = crypto.randomUUID().slice(0, 8).toUpperCase();
      const scoped = (formText) => {
        const scope = page.locator('form').filter({ hasText: formText });
        return (name) => scope.locator('[name="' + name + '"]');
      };
      await page.goto('/inventory/warehouses');
      const storeField = scoped('Add warehouse');
      await storeField('code').fill('BW-' + tag);
      await storeField('name').fill('Browser store');
      await storeField('location').fill('Kigali');
      await button('Add warehouse').click();
      await page
        .locator('article')
        .filter({ hasText: 'BW-' + tag })
        .waitFor();
      await page.goto('/inventory/items');
      const itemField = scoped('Add item');
      await itemField('code').fill('BI-' + tag);
      await itemField('name').fill('Browser item ' + tag);
      await itemField('unit').fill('box');
      await itemField('reorderLevel').fill('3');
      await button('Add item').click();
      await page
        .locator('article')
        .filter({ hasText: 'BI-' + tag })
        .waitFor();
      const pick = async (locator, text) =>
        locator.selectOption(
          await locator.locator('option').filter({ hasText: text }).getAttribute('value'),
        );
      await page.goto('/inventory/goods-receipt');
      const receiptField = scoped('Record goods receipt');
      await pick(receiptField('itemId'), 'BI-' + tag);
      await pick(receiptField('toWarehouseId'), 'BW-' + tag);
      await receiptField('quantity').fill('5');
      await button('Record goods receipt').click();
      await page
        .locator('article')
        .filter({ hasText: 'BI-' + tag })
        .getByText(/to BW-/)
        .waitFor();
      await employee.goto('/inventory/dashboard');
      await pick(employee.locator('[name="itemId"]'), 'BI-' + tag);
      await employee.locator('[name="quantity"]').fill('3');
      const purpose = 'Browser stock purpose ' + tag;
      await employee.locator('[name="purpose"]').fill(purpose);
      await employee.getByRole('button', { name: 'Submit request' }).click();
      const stockRequest = employee.locator('article').filter({ hasText: purpose });
      await stockRequest.getByText(/^PENDING/).waitFor();
      await page.goto('/inventory/requests');
      const pendingStock = page.locator('article').filter({ hasText: purpose });
      await pendingStock.getByLabel('Decision').selectOption('FULFILLED');
      await pick(pendingStock.locator('[name="warehouseId"]'), 'BW-' + tag);
      await pendingStock.getByRole('button', { name: 'Confirm decision' }).click();
      await pendingStock.waitFor({ state: 'detached' });
      await employee.reload();
      await stockRequest.getByText('FULFILLED · from BW-' + tag).waitFor();
      await page.goto('/inventory/stock-levels');
      await page.getByLabel('Only items below reorder level').check();
      await page
        .locator('article')
        .filter({ hasText: 'BI-' + tag })
        .getByText(/2 box in stock/)
        .waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed inventory warehouse, item, receipt, request fulfilment and low stock');
      const plate = crypto.randomUUID().slice(0, 6).toUpperCase();
      await page.goto('/fleet/registry');
      const vehicleField = scoped('Add vehicle');
      for (const [name, value] of [
        ['fleetNumber', 'BF-' + plate],
        ['registration', 'B' + plate],
        ['type', 'Pickup'],
        ['make', 'Toyota'],
        ['model', 'Hilux'],
        ['year', '2023'],
        ['seats', '4'],
        ['odometer', '500'],
      ])
        await vehicleField(name).fill(value);
      await button('Add vehicle').click();
      await page
        .locator('article')
        .filter({ hasText: 'BF-' + plate })
        .waitFor();
      // datetime-local takes local wall-clock time without seconds.
      const local = (hours) => {
        const d = new Date(Date.now() + hours * 3_600_000);
        return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      };
      const destination = 'Browser destination ' + plate;
      await employee.goto('/fleet/dashboard');
      await employee.locator('[name="destination"]').fill(destination);
      await employee.locator('[name="purpose"]').fill('Browser trip purpose');
      await employee.locator('[name="passengers"]').fill('2');
      await employee.locator('[name="startAt"]').fill(local(20));
      await employee.locator('[name="endAt"]').fill(local(23));
      await employee.getByRole('button', { name: 'Submit trip request' }).click();
      const journey = employee.locator('article').filter({ hasText: destination });
      await journey.getByText(/^PENDING ·/).waitFor();
      await page.goto('/fleet/approvals');
      const pendingTrip = page.locator('article').filter({ hasText: destination });
      await pendingTrip.getByText('Decide').click();
      await pendingTrip.getByLabel('Decision').selectOption('APPROVED');
      await pendingTrip
        .locator('[name="vehicleId"] option')
        .filter({ hasText: 'BF-' + plate })
        .waitFor({ state: 'attached' });
      await pick(pendingTrip.locator('[name="vehicleId"]'), 'BF-' + plate);
      await pendingTrip.getByLabel('Driver').fill('Browser driver');
      await pendingTrip.getByRole('button', { name: 'Confirm decision' }).click();
      await pendingTrip.waitFor({ state: 'detached' });
      await employee.reload();
      await journey.getByText(/^APPROVED ·/).waitFor();
      await journey
        .getByText('Vehicle BF-' + plate + ' · B' + plate + ' · driver Browser driver')
        .waitFor();
      await page.goto('/fleet/scheduling');
      const outbound = page.locator('article').filter({ hasText: destination });
      await outbound.getByLabel('Odometer at return').fill('640');
      await outbound.getByRole('button', { name: 'Record return' }).click();
      await outbound.waitFor({ state: 'detached' });
      await employee.reload();
      await journey.getByText(/^COMPLETED ·/).waitFor();
      await journey.getByText('Odometer 500 → 640 km').waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed fleet vehicle, trip request, vehicle assignment and return');
      const grantee = DEMO_USERS.filter((u) => u.roleCode === 'EMPLOYEE')[2];
      await page.goto('/users/' + grantee.id);
      await page
        .locator('[name="roleCode"] option', { hasText: 'FLEET MANAGER' })
        .waitFor({ state: 'attached' });
      await page.locator('[name="roleCode"]').selectOption('FLEET_MANAGER');
      await button('Grant role').click();
      await page.getByText("Role granted. It applies from the user's next sign-in.").waitFor();
      const granted = page.getByRole('row').filter({ hasText: 'FLEET MANAGER' });
      await granted.waitFor();
      page.once('dialog', (dialog) => dialog.accept());
      await granted.getByRole('button', { name: 'Revoke' }).click();
      await granted.waitFor({ state: 'detached' });
      await page.goto('/users/' + DEMO_USERS[0].id);
      await page.getByText('Another administrator must change your roles.').waitFor();
      assert.equal(await page.getByRole('button', { name: 'Revoke' }).count(), 0);
      assert.deepEqual(errors, []);
      console.log('Passed role grant and revocation from the user page');
      // Procurement: the department manager approves and, as a temporary storekeeper, receives.
      const manager = DEMO_USERS.find((u) => u.roleCode === 'DEPARTMENT_MANAGER');
      const setRole = async (person, code, on) => {
        await page.goto('/users/' + person.id);
        const name = code.replaceAll('_', ' ');
        const held = page.getByRole('row').filter({ hasText: name });
        if (on) {
          await page
            .locator('[name="roleCode"] option', { hasText: name })
            .waitFor({ state: 'attached' });
          await page.locator('[name="roleCode"]').selectOption(code);
          await button('Grant role').click();
          await held.waitFor();
        } else {
          page.once('dialog', (dialog) => dialog.accept());
          await held.getByRole('button', { name: 'Revoke' }).click();
          await held.waitFor({ state: 'detached' });
        }
      };
      await setRole(manager, 'STOREKEEPER', true);
      const approverPage = await openPage();
      await login(approverPage, manager);
      const justification = 'Browser justification ' + tag;
      await employee.goto('/procurement/dashboard');
      await pick(employee.locator('[name="itemId"]'), 'BI-' + tag);
      await employee.locator('[name="quantity"]').fill('3');
      await employee.locator('[name="estimatedPrice"]').fill('500');
      await employee.locator('[name="justification"]').fill(justification);
      await employee.getByRole('button', { name: 'Submit requisition' }).click();
      const myPurchase = employee.locator('article').filter({ hasText: justification });
      await myPurchase.getByText(/^PENDING ·/).waitFor();
      await approverPage.goto('/procurement/approvals');
      const toApprove = approverPage.locator('article').filter({ hasText: justification });
      await toApprove.getByLabel('Decision').selectOption('APPROVED');
      await toApprove.getByRole('button', { name: 'Confirm decision' }).click();
      await toApprove.waitFor({ state: 'detached' });
      await page.goto('/procurement/requisitions');
      const toOrder = page.locator('article').filter({ hasText: justification });
      await toOrder.getByText('Order', { exact: true }).click();
      await toOrder
        .locator('[name="supplierId"] option', { hasText: 'KGL-SUP' })
        .waitFor({ state: 'attached' });
      await pick(toOrder.locator('[name="supplierId"]'), 'KGL-SUP');
      await toOrder.getByRole('button', { name: 'Issue purchase order' }).click();
      await toOrder.getByText(/^ORDERED ·/).waitFor();
      const itemName = 'Browser item ' + tag;
      await page.goto('/procurement/receipts');
      await page
        .locator('article')
        .filter({ hasText: itemName })
        .getByText('Another storekeeper must receive your own order.')
        .waitFor();
      await approverPage.goto('/procurement/receipts');
      const toReceive = approverPage.locator('article').filter({ hasText: itemName });
      await toReceive.getByText('Receive', { exact: true }).click();
      await toReceive
        .locator('[name="warehouseId"] option', { hasText: 'BW-' + tag })
        .waitFor({ state: 'attached' });
      await pick(toReceive.locator('[name="warehouseId"]'), 'BW-' + tag);
      await toReceive.getByRole('button', { name: 'Record delivery' }).click();
      // Storekeepers list only open orders, so a fully received order leaves the list.
      await toReceive.waitFor({ state: 'detached' });
      await employee.reload();
      await myPurchase.getByText(/RECEIVED \(3 received\)/).waitFor();
      // The delivery reaches Inventory through the outbox within a few seconds.
      let restocked = false;
      for (let i = 0; i < 20 && !restocked; i++) {
        await page.goto('/inventory/stock-levels');
        const level = page.locator('article').filter({ hasText: 'BI-' + tag });
        await level.waitFor();
        restocked = (await level.getByText(/^5 box in stock/).count()) > 0;
        if (!restocked) await page.waitForTimeout(500);
      }
      assert.ok(restocked, 'delivered stock in inventory');
      await setRole(manager, 'STOREKEEPER', false);
      await approverPage.close();
      assert.deepEqual(errors, []);
      console.log('Passed procurement requisition, approval, order, delivery and restock');
      // Finance: the admin records, the department manager approves, an employee pays.
      const payer = DEMO_USERS.find((u) => u.roleCode === 'EMPLOYEE');
      await setRole(manager, 'FINANCE_MANAGER', true);
      await setRole(payer, 'FINANCE_OFFICER', true);
      const invoiceNumber = 'BRW-' + tag;
      // The admin opens a cost centre and gives it exactly the invoice's amount.
      const centreCode = 'BC-' + tag;
      await page.goto('/finance/cost-centers');
      const centreField = scoped('Add a cost centre');
      await centreField('code').fill(centreCode);
      await centreField('name').fill('Browser centre');
      await button('Add cost centre').click();
      await page
        .locator('article')
        .filter({ hasText: centreCode })
        .getByText('Open', { exact: true })
        .waitFor();
      await page.goto('/finance/budget-monitoring');
      const budgetField = scoped('Set a budget for');
      await budgetField('costCentreId')
        .locator('option', { hasText: centreCode })
        .waitFor({ state: 'attached' });
      await pick(budgetField('costCentreId'), centreCode);
      await budgetField('amount').fill('1650');
      await button('Save budget').click();
      const centreBudget = page.locator('article').filter({ hasText: centreCode });
      await centreBudget.getByText('Available RWF 1,650').waitFor();
      await page.goto('/finance/invoices');
      const invoiceField = scoped('Record a supplier invoice');
      await invoiceField('orderId')
        .locator('option', { hasText: itemName })
        .waitFor({ state: 'attached' });
      await pick(invoiceField('orderId'), itemName);
      await invoiceField('costCentreId')
        .locator('option', { hasText: centreCode })
        .waitFor({ state: 'attached' });
      await pick(invoiceField('costCentreId'), centreCode);
      await invoiceField('invoiceNumber').fill(invoiceNumber);
      await invoiceField('invoiceDate').fill(new Date().toISOString().slice(0, 10));
      await invoiceField('quantity').fill('3');
      await invoiceField('unitPrice').fill('550');
      await button('Record invoice').click();
      const booked = page.locator('article').filter({ hasText: invoiceNumber });
      await booked.getByText(/^RECORDED · EXCEPTION/).waitFor();
      const financeApprover = await openPage();
      await login(financeApprover, manager);
      await financeApprover.goto('/finance/approvals');
      const toDecide = financeApprover.locator('article').filter({ hasText: invoiceNumber });
      await toDecide.getByLabel('Decision').selectOption('APPROVED');
      await toDecide.getByLabel('Comments').fill('Agreed delivery surcharge');
      await toDecide.getByRole('button', { name: 'Confirm decision' }).click();
      await toDecide.waitFor({ state: 'detached' });
      const payerPage = await openPage();
      await login(payerPage, payer);
      await payerPage.goto('/finance/payments');
      const toPay = payerPage.locator('article').filter({ hasText: invoiceNumber });
      await toPay.getByLabel('Payment reference').fill('TRX-' + tag);
      await toPay.getByRole('button', { name: 'Record payment' }).click();
      await toPay.waitFor({ state: 'detached' });
      await page.reload();
      await booked.getByText(/^PAID · EXCEPTION/).waitFor();
      await booked.getByText('Comments: Agreed delivery surcharge').waitFor();
      await booked.getByText('Charged to ' + centreCode).waitFor();
      await page.goto('/finance/budget-monitoring');
      await centreBudget.getByText('Reserved RWF 0 · spent RWF 1,650').waitFor();
      await centreBudget.getByText('Available RWF 0').waitFor();
      await setRole(manager, 'FINANCE_MANAGER', false);
      await setRole(payer, 'FINANCE_OFFICER', false);
      await financeApprover.close();
      await payerPage.close();
      assert.deepEqual(errors, []);
      console.log('Passed finance budget, invoice exception, approval and payment');
      // Visitors: the admin opens a site, an employee hosts, the admin approves and admits.
      const siteCode = 'BS-' + tag;
      await page.goto('/visitors/sites');
      const siteField = scoped('Add a site');
      await siteField('code').fill(siteCode);
      await siteField('name').fill('Browser gate');
      await siteField('location').fill('Kigali');
      await button('Add site').click();
      await page.locator('article').filter({ hasText: siteCode }).waitFor();
      const guestName = 'Browser guest ' + tag;
      await employee.goto('/visitors/requests/mine');
      await employee
        .locator('[name="siteId"] option', { hasText: siteCode })
        .waitFor({ state: 'attached' });
      await pick(employee.locator('[name="siteId"]'), siteCode);
      await employee.locator('[name="visitorName"]').fill(guestName);
      await employee.locator('[name="idNumber"]').fill('PB' + tag);
      await employee.locator('[name="purpose"]').fill('Browser meeting');
      await employee.locator('[name="startAt"]').fill(local(0.25));
      await employee.locator('[name="endAt"]').fill(local(3));
      await employee.getByRole('button', { name: 'Request visit' }).click();
      const myGuest = employee.locator('article').filter({ hasText: guestName });
      await myGuest.getByText(/^PENDING ·/).waitFor();
      await page.goto('/visitors/requests/pending');
      const toClear = page.locator('article').filter({ hasText: guestName });
      await toClear.getByLabel('Decision').selectOption('APPROVED');
      await toClear.getByRole('button', { name: 'Confirm decision' }).click();
      await toClear.waitFor({ state: 'detached' });
      await page.goto('/visitors/check-in');
      const arriving = page.locator('article').filter({ hasText: guestName });
      await arriving.getByLabel('Badge number').fill('V-' + tag);
      await arriving.getByRole('button', { name: 'Check in' }).click();
      await arriving.waitFor({ state: 'detached' });
      await page.goto('/visitors/on-site');
      const inside = page.locator('article').filter({ hasText: guestName });
      await inside.getByText('Badge V-' + tag, { exact: false }).waitFor();
      await inside.getByRole('button', { name: 'Check out' }).click();
      await inside.waitFor({ state: 'detached' });
      await employee.reload();
      await myGuest.getByText(/^CHECKED OUT ·/).waitFor();
      // A denial the admin adds must be lifted by someone else.
      await page.goto('/visitors/blacklist');
      const denyField = scoped('Deny a person entry');
      await denyField('name').fill('Denied ' + tag);
      await denyField('idNumber').fill('DN' + tag);
      await denyField('reason').fill('Browser check');
      await button('Add to denied list').click();
      await page
        .locator('article')
        .filter({ hasText: 'Denied ' + tag })
        .getByText('Another security officer must lift your denial.')
        .waitFor();
      assert.deepEqual(errors, []);
      console.log('Passed visitor site, request, approval, check-in, check-out and denial');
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
