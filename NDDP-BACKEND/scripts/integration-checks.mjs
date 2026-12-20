import assert from 'node:assert/strict';
import { DEMO_USERS, DEMO_PASSWORD, DEMO_MFA_OTP } from '../shared-seeds/demo-users.ts';
export async function verify(url) {
  async function call(path, token, body, status = 200, method) {
    const response = await fetch(url + '/api/svc/' + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, status, path + ' returned ' + response.status);
    const result = await response.json();
    return result.success ? result.data : result;
  }
  const login = (user, status = 200) =>
    call(
      'auth/auth/login',
      null,
      {
        email: user.email,
        password: DEMO_PASSWORD,
        deviceName: 'integration',
        deviceId: crypto.randomUUID(),
      },
      status,
    );
  const admin = await login(DEMO_USERS[0]);
  const token = admin.accessToken;
  assert.ok(token);
  const profile = await call('user/users/me', token);
  assert.equal(profile.id, DEMO_USERS[0].id);
  const permissions = await call('authorization/authorization/me/permissions', token);
  assert.ok(permissions.roles.includes('SUPER_ADMIN'));
  assert.ok((await call('personnel/personnel', token)).meta.total > 0);
  assert.ok(
    (await call('audit/audit-logs', token)).data.some(
      (r) => r.userId === profile.id && r.action === 'auth.user.login.success',
    ),
  );
  console.log('Passed login, profile, roles, personnel and audit');
  const employee = DEMO_USERS.find((u) => u.roleCode === 'EMPLOYEE');
  const limited = await login(employee);
  const registration = {
    userId: crypto.randomUUID(),
    email: 'example@example.test',
    password: DEMO_PASSWORD,
  };
  await call('auth/auth/register', null, registration, 401);
  await call('auth/auth/register', limited.accessToken, registration, 403);
  await call('auth/auth/register', token, { ...registration, email: 'invalid' }, 400);
  await call('auth/auth/register', token, { ...registration, password: 'weak' }, 400);
  await call('personnel/personnel', limited.accessToken, undefined, 403);
  await call(
    'notification/broadcasts',
    token,
    { title: 'Integration notice', recipientIds: [employee.id] },
    201,
  );
  assert.equal(
    (await call('notification/notifications/inbox', limited.accessToken)).data[0].title,
    'Integration notice',
  );
  assert.equal((await call('notification/notifications/inbox', token)).meta.total, 0);
  console.log('Passed role enforcement and inbox isolation');
  const employeeToken = limited.accessToken;
  const date = new Date(Date.now() + 7 * 86400000);
  while ([0, 6].includes(date.getUTCDay())) date.setUTCDate(date.getUTCDate() + 1);
  const day = date.toISOString().slice(0, 10);
  const balance = async () =>
    (await call('leave/leave-balances/me?year=' + day.slice(0, 4), employeeToken)).find(
      (b) => b.leaveTypeId === 'lt1',
    );
  const before = await balance();
  for (const status of ['REJECTED', 'APPROVED']) {
    const request = await call(
      'leave/leave-requests',
      employeeToken,
      { startDate: day, endDate: day, leaveTypeId: 'lt1', reason: 'Private test reason' },
      201,
    );
    const reserved = await balance();
    assert.equal(reserved.pendingDays, before.pendingDays + 1);
    assert.equal(reserved.availableDays, before.availableDays - 1);
    assert.equal(reserved.usedDays, before.usedDays);
    await call('leave/leave-requests/pending-approvals', employeeToken, undefined, 403);
    const queue = await call('leave/leave-requests/pending-approvals', token);
    assert.ok(queue.data.some((r) => r.id === request.id));
    await call('leave/leave-requests/' + request.id + '/status', token, { status }, 200, 'PATCH');
    const after = await balance();
    const used = status === 'APPROVED' ? 1 : 0;
    assert.equal(after.availableDays, before.availableDays - used);
    assert.equal(after.usedDays, before.usedDays + used);
    assert.equal(after.pendingDays, before.pendingDays);
    let delivered = false;
    for (let i = 0; i < 25; i++) {
      const logs = await call('audit/audit-logs', token);
      const notices = await call('notification/notifications/inbox', employeeToken);
      const reviewers = await call('notification/notifications/inbox', token);
      if (
        logs.data.some(
          (r) =>
            r.action === 'leave.' + status.toLowerCase() &&
            r.correlationId === request.requestNumber,
        ) &&
        notices.data.some(
          (r) => r.title === 'Leave ' + request.requestNumber + ' ' + status.toLowerCase(),
        ) &&
        reviewers.data.some((r) => r.title === 'Leave ' + request.requestNumber + ' submitted')
      ) {
        assert.ok(!JSON.stringify([notices, logs, reviewers]).includes('Private test reason'));
        delivered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(delivered, 'leave audit and notifications');
  }
  console.log(
    'Passed leave reservation, rejection, approval, balance, notification and audit checks',
  );
  const calendar = 'calendar/events';
  const meeting = {
    title: 'Personal appointment',
    startAt: day + 'T09:00:00.000Z',
    endAt: day + 'T10:00:00.000Z',
  };
  await call(calendar, employeeToken, { ...meeting, endAt: meeting.startAt }, 400);
  await call(calendar, employeeToken, { ...meeting, startAt: '2027-02-30T09:00:00.000Z' }, 400);
  const created = await call(calendar, employeeToken, { ...meeting, owner: DEMO_USERS[0].id }, 201);
  const path = calendar + '/' + created.id;
  assert.equal((await call(calendar, employeeToken)).data[0].id, created.id);
  assert.equal((await call(calendar, token)).meta.total, 0);
  await call(path, token, undefined, 404);
  await call(path, token, meeting, 404, 'PATCH');
  await call(path, token, { cancelled: true }, 404, 'PATCH');
  const revised = { ...meeting, endAt: day + 'T11:00:00.000Z' };
  await call(path, employeeToken, revised, 200, 'PATCH');
  assert.deepEqual(await call(path, employeeToken), { ...revised, id: created.id });
  await call(path, employeeToken, { cancelled: true }, 200, 'PATCH');
  await call(path, employeeToken, undefined, 404);
  await call(path, employeeToken, meeting, 404, 'PATCH');
  assert.equal((await call(calendar, employeeToken)).meta.total, 0);
  console.log('Passed calendar ownership, validation, rescheduling and cancellation');
  const code = 'INT-' + crypto.randomUUID().slice(0, 8).toUpperCase();
  const lesson = { code, title: 'Integration course', capacity: 1, durationDays: 2 };
  await call('training/courses', employeeToken, lesson, 403);
  await call('training/courses', token, { ...lesson, capacity: 0 }, 400);
  const course = await call('training/courses', token, lesson, 201);
  await call('training/courses', token, lesson, 409);
  const listed = await call('training/courses?limit=100', employeeToken);
  assert.ok(listed.data.some((c) => c.id === course.id && c.enrolledCount === 0));
  await call('training/enrollments', employeeToken, undefined, 403);
  const seat = await call('training/enrollments', employeeToken, { courseId: course.id }, 201);
  await call('training/enrollments', employeeToken, { courseId: course.id }, 409);
  await call('training/enrollments', token, { courseId: course.id }, 409);
  const status = (id) => 'training/enrollments/' + id + '/status';
  await call(status(seat.id), employeeToken, { status: 'COMPLETED' }, 403, 'PATCH');
  const done = await call(status(seat.id), token, { status: 'COMPLETED', score: 88 }, 200, 'PATCH');
  assert.equal(done.score, 88);
  await call(status(seat.id), employeeToken, { status: 'WITHDRAWN' }, 409, 'PATCH');
  const own = await call('training/enrollments', token, { courseId: course.id }, 201);
  await call(status(own.id), token, { status: 'COMPLETED' }, 403, 'PATCH');
  await call(status(own.id), employeeToken, { status: 'WITHDRAWN' }, 404, 'PATCH');
  await call(status(own.id), token, { status: 'WITHDRAWN' }, 200, 'PATCH');
  const history = await call('training/enrollments/me', employeeToken);
  assert.deepEqual(
    history.data.map((e) => [e.courseTitle, e.status]),
    [['Integration course', 'COMPLETED']],
  );
  await call('training/courses/' + course.id, token, { status: 'ARCHIVED' }, 200, 'PATCH');
  await call('training/enrollments', employeeToken, { courseId: course.id }, 409);
  console.log('Passed training catalog, seat limits, completion and withdrawal');
  let trained = false;
  for (let i = 0; i < 25 && !trained; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const managers = await call('notification/notifications/inbox', token);
    trained =
      logs.data.some((r) => r.action === 'training.completed' && r.correlationId === seat.id) &&
      logs.data.some((r) => r.action === 'training.course_archived' && r.correlationId === code) &&
      notices.data.some((r) => r.title === 'Training ' + code + ' completed') &&
      managers.data.some((r) => r.title === 'Training ' + code + ' enrolled');
    if (!trained) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(trained, 'training audit and notifications');
  console.log('Passed training audit and notification delivery');
  const officer = await login(DEMO_USERS.find((u) => u.roleCode === 'DEPARTMENT_MANAGER'));
  const cycleName = 'Integration cycle ' + crypto.randomUUID().slice(0, 8);
  const period = { name: cycleName, startDate: day, endDate: day };
  await call('performance/cycles', employeeToken, period, 403);
  await call('performance/cycles', officer.accessToken, period, 403);
  const cycle = await call('performance/cycles', token, period, 201);
  const goal = await call(
    'performance/objectives',
    employeeToken,
    { title: 'Integration objective', dueDate: day },
    201,
  );
  await call('performance/objectives/' + goal.id, token, { progress: 50 }, 404, 'PATCH');
  await call('performance/objectives/' + goal.id, employeeToken, { progress: 50 }, 200, 'PATCH');
  await call('performance/objectives?userId=' + employee.id, employeeToken, undefined, 403);
  const goals = await call('performance/objectives?userId=' + employee.id, officer.accessToken);
  assert.ok(goals.data.some((g) => g.id === goal.id && g.progress === 50));
  const assessment = { cycleId: cycle.id, selfAssessment: 'Private self review', selfRating: 4 };
  const appraisal = await call('performance/reviews', employeeToken, assessment, 201);
  await call('performance/reviews', employeeToken, assessment, 409);
  await call('performance/reviews/pending', employeeToken, undefined, 403);
  const queue = await call('performance/reviews/pending?limit=100', officer.accessToken);
  assert.ok(queue.data.some((r) => r.id === appraisal.id));
  const verdict = { rating: 4, comments: 'Private reviewer note' };
  const appraisalPath = 'performance/reviews/' + appraisal.id;
  await call(appraisalPath, employeeToken, verdict, 403, 'PATCH');
  await call(appraisalPath, officer.accessToken, verdict, 200, 'PATCH');
  await call(appraisalPath, token, verdict, 409, 'PATCH');
  await call('performance/cycles/' + cycle.id, token, { status: 'CLOSED' }, 200, 'PATCH');
  const reviewed = (await call('performance/reviews/me', employeeToken)).data.find(
    (r) => r.id === appraisal.id,
  );
  assert.equal(reviewed.rating, 4);
  let appraised = false;
  for (let i = 0; i < 25 && !appraised; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const reviewers = await call('notification/notifications/inbox', officer.accessToken);
    const ref = appraisal.reviewNumber;
    appraised =
      logs.data.some(
        (r) => r.action === 'performance.review_completed' && r.correlationId === ref,
      ) &&
      logs.data.some(
        (r) => r.action === 'performance.cycle_closed' && r.correlationId === cycle.id,
      ) &&
      notices.data.some((r) => r.title === 'Performance review ' + ref + ' completed') &&
      reviewers.data.some((r) => r.title === 'Performance review ' + ref + ' submitted');
    if (appraised) assert.ok(!JSON.stringify([logs, notices, reviewers]).includes('Private'));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(appraised, 'performance audit and notifications');
  console.log(
    'Passed performance objectives, reviewer pool, cycle closing, audit and notifications',
  );
  const recruiter = await login(DEMO_USERS.find((u) => u.roleCode === 'RECRUITMENT_OFFICER'));
  const closingDate = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
  const opening = {
    title: 'Integration vacancy',
    department: 'IT',
    location: 'Kigali',
    closingDate,
  };
  await call('recruitment/vacancies', employeeToken, opening, 403);
  const vacancy = await call('recruitment/vacancies', recruiter.accessToken, opening, 201);
  const openings = await call('recruitment/vacancies?limit=100', employeeToken);
  assert.ok(openings.data.some((v) => v.id === vacancy.id));
  const applied = await call(
    'recruitment/applications',
    employeeToken,
    { vacancyId: vacancy.id, coverNote: 'Private cover note' },
    201,
  );
  await call('recruitment/applications', employeeToken, { vacancyId: vacancy.id }, 409);
  const candidate = {
    vacancyId: vacancy.id,
    candidateName: 'External Candidate',
    candidateEmail: 'candidate-' + crypto.randomUUID().slice(0, 8) + '@example.test',
  };
  await call('recruitment/applications', employeeToken, candidate, 403);
  const external = await call('recruitment/applications', recruiter.accessToken, candidate, 201);
  await call('recruitment/applications', employeeToken, undefined, 403);
  const stage = (id) => 'recruitment/applications/' + id + '/stage';
  await call(stage(applied.id), employeeToken, { stage: 'SCREENING' }, 403, 'PATCH');
  await call(stage(applied.id), recruiter.accessToken, { stage: 'OFFER' }, 409, 'PATCH');
  for (const next of ['SCREENING', 'INTERVIEW', 'OFFER', 'HIRED'])
    await call(
      stage(applied.id),
      recruiter.accessToken,
      { stage: next, note: 'Private note' },
      200,
      'PATCH',
    );
  await call(stage(external.id), recruiter.accessToken, { stage: 'SCREENING' }, 200, 'PATCH');
  await call(stage(external.id), recruiter.accessToken, { stage: 'HIRED' }, 409, 'PATCH');
  const all = await call('recruitment/vacancies?status=ALL&limit=100', recruiter.accessToken);
  assert.equal(all.data.find((v) => v.id === vacancy.id).status, 'FILLED');
  const trail = await call('recruitment/applications/' + applied.id + '/history', employeeToken);
  assert.deepEqual(
    trail.map((h) => h.toStage),
    ['APPLIED', 'SCREENING', 'INTERVIEW', 'OFFER', 'HIRED'],
  );
  assert.ok(!JSON.stringify(trail).includes('Private note'));
  let recruited = false;
  for (let i = 0; i < 25 && !recruited; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const recruiters = await call('notification/notifications/inbox', recruiter.accessToken);
    const ref = applied.reference;
    recruited =
      logs.data.some(
        (r) => r.action === 'recruitment.application_hired' && r.correlationId === ref,
      ) &&
      logs.data.some(
        (r) => r.action === 'recruitment.vacancy_filled' && r.correlationId === vacancy.reference,
      ) &&
      notices.data.some((r) => r.title === 'Application ' + ref + ' hired') &&
      recruiters.data.some((r) => r.title === 'Application ' + ref + ' submitted');
    if (recruited) assert.ok(!JSON.stringify([logs, notices, recruiters]).includes('Private'));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(recruited, 'recruitment audit and notifications');
  console.log(
    'Passed recruitment vacancies, pipeline stages, hiring limit, privacy, audit and notifications',
  );
  const fundCode = 'INT-' + crypto.randomUUID().slice(0, 8).toUpperCase();
  const fund = { code: fundCode, name: 'Integration fund', budget: 100000, maxAward: 80000 };
  await call('welfare/programs', employeeToken, fund, 403);
  await call('welfare/programs', officer.accessToken, fund, 403);
  const program = await call('welfare/programs', token, fund, 201);
  const offered = await call('welfare/programs', employeeToken);
  assert.ok(offered.some((p) => p.id === program.id && p.budget === undefined));
  const ask = {
    programId: program.id,
    amount: 70000,
    reason: 'Private hardship reason',
    urgent: true,
  };
  await call('welfare/requests', employeeToken, { ...ask, amount: 90000 }, 400);
  const plea = await call('welfare/requests', employeeToken, ask, 201);
  await call('welfare/requests', employeeToken, ask, 409);
  await call('welfare/requests/pending', employeeToken, undefined, 403);
  await call('welfare/requests/pending', officer.accessToken, undefined, 403);
  const pleaPath = 'welfare/requests/' + plea.id + '/status';
  await call(pleaPath, employeeToken, { status: 'APPROVED' }, 403, 'PATCH');
  await call(pleaPath, token, { status: 'PAID' }, 409, 'PATCH');
  await call(pleaPath, token, { status: 'APPROVED', approvedAmount: 60000 }, 200, 'PATCH');
  await call(pleaPath, token, { status: 'PAID' }, 200, 'PATCH');
  const funds = await call('welfare/programs', token);
  assert.equal(funds.find((p) => p.id === program.id).remaining, 40000);
  await call('welfare/programs/' + program.id, token, { budget: 50000 }, 409, 'PATCH');
  let supported = false;
  for (let i = 0; i < 25 && !supported; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const managers = await call('notification/notifications/inbox', token);
    const ref = plea.reference;
    supported =
      logs.data.some((r) => r.action === 'welfare.request_paid' && r.correlationId === ref) &&
      logs.data.some(
        (r) => r.action === 'welfare.program_created' && r.correlationId === fundCode,
      ) &&
      notices.data.some((r) => r.title === 'Welfare request ' + ref + ' approved') &&
      notices.data.some((r) => r.title === 'Welfare request ' + ref + ' paid') &&
      managers.data.some((r) => r.title === 'Welfare request ' + ref + ' submitted');
    if (supported) assert.ok(!JSON.stringify([logs, notices, managers]).includes('Private'));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(supported, 'welfare audit and notifications');
  console.log(
    'Passed welfare programs, budget control, approval, payment, privacy, audit and notifications',
  );
  const tag = crypto.randomUUID().slice(0, 8).toUpperCase();
  const store = { code: 'WH-' + tag, name: 'Integration store', location: 'Kigali' };
  await call('inventory/warehouses', employeeToken, store, 403);
  await call('inventory/warehouses', officer.accessToken, store, 403);
  const warehouse = await call('inventory/warehouses', token, store, 201);
  const stockItem = await call(
    'inventory/items',
    token,
    { code: 'IT-' + tag, name: 'Integration item', unit: 'box', reorderLevel: 5 },
    201,
  );
  const receive = {
    kind: 'RECEIPT',
    itemId: stockItem.id,
    quantity: 6,
    toWarehouseId: warehouse.id,
  };
  await call('inventory/movements', officer.accessToken, receive, 403);
  await call('inventory/movements', token, receive, 201);
  await call(
    'inventory/movements',
    token,
    { kind: 'ISSUE', itemId: stockItem.id, quantity: 7, fromWarehouseId: warehouse.id },
    409,
  );
  await call('inventory/stock-levels', employeeToken, undefined, 403);
  const stockLevel = (
    await call('inventory/stock-levels?limit=100', officer.accessToken)
  ).data.find((l) => l.id === stockItem.id);
  assert.deepEqual([stockLevel.total, stockLevel.low], [6, false]);
  const need = { itemId: stockItem.id, quantity: 2, purpose: 'Private purpose text' };
  const order = await call('inventory/requests', employeeToken, need, 201);
  await call('inventory/requests/pending', employeeToken, undefined, 403);
  const orderPath = 'inventory/requests/' + order.id;
  const fulfil = { status: 'FULFILLED', warehouseId: warehouse.id };
  await call(orderPath, employeeToken, fulfil, 403, 'PATCH');
  await call(orderPath, token, fulfil, 200, 'PATCH');
  await call(orderPath, token, fulfil, 409, 'PATCH');
  const restocked = (await call('inventory/stock-levels?low=true&limit=100', officer.accessToken))
    .data;
  assert.ok(restocked.some((l) => l.id === stockItem.id && l.total === 4 && l.low));
  let stocked = false;
  for (let i = 0; i < 25 && !stocked; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const keepers = await call('notification/notifications/inbox', token);
    const ref = order.reference;
    stocked =
      logs.data.some(
        (r) => r.action === 'inventory.request_fulfilled' && r.correlationId === ref,
      ) &&
      logs.data.some((r) => r.action === 'inventory.issue') &&
      notices.data.some((r) => r.title === 'Stock request ' + ref + ' fulfilled') &&
      keepers.data.some((r) => r.title === 'Stock request ' + ref + ' submitted');
    if (stocked) assert.ok(!JSON.stringify([logs, notices, keepers]).includes('Private'));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(stocked, 'inventory audit and notifications');
  console.log('Passed inventory movements, stock limits, requests, audit and notifications');
  const plate = crypto.randomUUID().slice(0, 6).toUpperCase();
  const vehicle = {
    fleetNumber: 'FL-' + plate,
    registration: 'R' + plate,
    type: 'Pickup',
    make: 'Toyota',
    model: 'Hilux',
    year: 2023,
    seats: 4,
  };
  await call('fleet/vehicles', employeeToken, vehicle, 403);
  const truck = await call('fleet/vehicles', token, vehicle, 201);
  const hours = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
  const journey = {
    purpose: 'Private journey purpose',
    destination: 'Rubavu',
    passengers: 2,
    startAt: hours(48),
    endAt: hours(52),
  };
  const outing = await call('fleet/trips', employeeToken, journey, 201);
  const clashing = await call('fleet/trips', officer.accessToken, journey, 201);
  await call('fleet/trips/pending', employeeToken, undefined, 403);
  const tripPath = 'fleet/trips/' + outing.id;
  const booking = { status: 'APPROVED', vehicleId: truck.id, driver: 'Integration driver' };
  await call(tripPath, employeeToken, booking, 403, 'PATCH');
  await call(tripPath, token, booking, 200, 'PATCH');
  await call('fleet/trips/' + clashing.id, token, booking, 409, 'PATCH');
  await call(
    'fleet/maintenance',
    token,
    {
      vehicleId: truck.id,
      kind: 'SERVICE',
      description: 'Service',
      startAt: hours(50),
      endAt: hours(51),
    },
    409,
  );
  await call(tripPath, token, { status: 'COMPLETED', endOdometer: 120 }, 200, 'PATCH');
  await call(tripPath, token, { status: 'COMPLETED', endOdometer: 130 }, 409, 'PATCH');
  let routed = false;
  for (let i = 0; i < 25 && !routed; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const managers = await call('notification/notifications/inbox', token);
    const ref = outing.reference;
    routed =
      logs.data.some((r) => r.action === 'fleet.trip_completed' && r.correlationId === ref) &&
      notices.data.some((r) => r.title === 'Trip request ' + ref + ' approved') &&
      notices.data.some((r) => r.title === 'Trip request ' + ref + ' completed') &&
      managers.data.some((r) => r.title === 'Trip request ' + ref + ' submitted');
    if (routed) assert.ok(!JSON.stringify([logs, notices, managers]).includes('Private'));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(routed, 'fleet audit and notifications');
  console.log('Passed fleet vehicles, booking conflicts, trip lifecycle, audit and notifications');
  // Role administration: a granted role applies from the user's next access token.
  const clerk = DEMO_USERS.filter((u) => u.roleCode === 'EMPLOYEE')[1];
  let clerkSession = await login(clerk);
  const role = { userId: clerk.id, roleCode: 'STOREKEEPER' };
  await call('authorization/assignments', employeeToken, role, 403);
  await call('authorization/assignments', officer.accessToken, role, 403);
  await call(
    'authorization/assignments',
    token,
    { userId: profile.id, roleCode: 'HR_MANAGER' },
    403,
  );
  await call('inventory/stock-levels', clerkSession.accessToken, undefined, 403);
  await call('authorization/assignments', token, role, 201);
  await call('authorization/assignments', token, role, 409);
  const renew = async () =>
    (clerkSession = await call('auth/auth/refresh', null, {
      refreshToken: clerkSession.refreshToken,
    }));
  await renew();
  await call('inventory/stock-levels', clerkSession.accessToken);
  await call('authorization/assignments/revoke', token, role, 201);
  await renew();
  await call('inventory/stock-levels', clerkSession.accessToken, undefined, 403);
  let announced = false;
  for (let i = 0; i < 25 && !announced; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', clerkSession.accessToken);
    announced =
      logs.data.some((r) => r.action === 'authorization.role_granted' && r.userId === profile.id) &&
      logs.data.some((r) => r.action === 'authorization.role_revoked') &&
      notices.data.some((r) => r.title === 'Role STOREKEEPER granted') &&
      notices.data.some((r) => r.title === 'Role STOREKEEPER revoked');
    if (!announced) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(announced, 'role change audit and notifications');
  console.log('Passed role grant and revocation, token refresh, audit and notifications');
  // Procurement: employee requests, manager approves, admin buys, a storekeeper receives into stock.
  const vendor = await call(
    'procurement/suppliers',
    token,
    { code: 'SUP-' + tag, name: 'Integration supplier', contact: 'supplier@example.test' },
    201,
  );
  await call('procurement/suppliers', employeeToken, { code: 'X', name: 'X', contact: 'X' }, 403);
  const purchase = await call(
    'procurement/requisitions',
    employeeToken,
    {
      itemId: stockItem.id,
      quantity: 5,
      estimatedPrice: 1000,
      justification: 'Private justification',
    },
    201,
  );
  assert.deepEqual([purchase.itemCode, purchase.unit], ['IT-' + tag, 'box']);
  const purchasePath = 'procurement/requisitions/' + purchase.id;
  await call(purchasePath, employeeToken, { status: 'APPROVED' }, 403, 'PATCH');
  await call(purchasePath, officer.accessToken, { status: 'APPROVED' }, 200, 'PATCH');
  const po = await call(
    'procurement/orders',
    token,
    { requisitionId: purchase.id, supplierId: vendor.id, unitPrice: 900 },
    201,
  );
  const receiptPath = 'procurement/orders/' + po.id + '/receipts';
  await call(receiptPath, token, { quantity: 5, warehouseId: warehouse.id }, 403);
  await call('authorization/assignments', token, role, 201);
  await renew();
  await call(
    receiptPath,
    clerkSession.accessToken,
    { quantity: 6, warehouseId: warehouse.id },
    409,
  );
  const delivered = await call(
    receiptPath,
    clerkSession.accessToken,
    { quantity: 5, warehouseId: warehouse.id },
    201,
  );
  assert.equal(delivered.status, 'RECEIVED');
  let stockedUp = false;
  for (let i = 0; i < 25 && !stockedUp; i++) {
    const level = (await call('inventory/stock-levels?limit=100', officer.accessToken)).data.find(
      (l) => l.id === stockItem.id,
    );
    const notices = await call('notification/notifications/inbox', employeeToken);
    const approvers = await call('notification/notifications/inbox', officer.accessToken);
    const logs = await call('audit/audit-logs', token);
    stockedUp =
      level.total === 9 &&
      notices.data.some((r) => r.title === 'Purchase order ' + po.reference + ' delivered') &&
      approvers.data.some((r) => r.title === 'Requisition ' + purchase.reference + ' submitted') &&
      logs.data.some(
        (r) => r.action === 'procurement.order_received' && r.correlationId === po.reference,
      );
    if (stockedUp) assert.ok(!JSON.stringify([notices, approvers, logs]).includes('Private'));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(stockedUp, 'procurement delivery into inventory, audit and notifications');
  const intake = await call('inventory/movements?kind=RECEIPT&itemId=' + stockItem.id, token);
  assert.equal(intake.data.filter((m) => m.note === 'Purchase order ' + po.reference).length, 1);
  await call('authorization/assignments/revoke', token, role, 201);
  console.log(
    'Passed procurement duties, purchase order, delivery into inventory, audit and notifications',
  );
  // Finance: the clerk records, the department manager approves, the admin pays.
  const managerUser = DEMO_USERS.find((u) => u.roleCode === 'DEPARTMENT_MANAGER');
  const financeRoles = [
    { userId: clerk.id, roleCode: 'FINANCE_OFFICER' },
    { userId: managerUser.id, roleCode: 'FINANCE_MANAGER' },
  ];
  await call('finance/billable-orders', clerkSession.accessToken, undefined, 403);
  for (const grant of financeRoles) await call('authorization/assignments', token, grant, 201);
  await renew();
  const approverSession = await call('auth/auth/refresh', null, {
    refreshToken: officer.refreshToken,
  });
  const billable = await call('finance/billable-orders', clerkSession.accessToken);
  assert.equal(billable.find((o) => o.id === po.id).uninvoiced, 5);
  // The manager opens a cost centre whose budget holds exactly this invoice.
  const today = new Date().toISOString().slice(0, 10);
  const fiscalYear = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < 7 ? 1 : 0);
  await call('finance/cost-centres', clerkSession.accessToken, { code: 'X', name: 'X' }, 403);
  const centre = await call(
    'finance/cost-centres',
    approverSession.accessToken,
    { code: 'CC-' + tag, name: 'Integration ' + tag },
    201,
  );
  const allowance = { costCentreId: centre.id, fiscalYear, amount: 4499 };
  await call('finance/budgets', approverSession.accessToken, allowance, 200, 'PUT');
  const bill = {
    costCentreId: centre.id,
    orderId: po.id,
    invoiceNumber: 'INT-' + tag,
    invoiceDate: today,
    quantity: 5,
    unitPrice: 900,
  };
  await call('finance/invoices', employeeToken, bill, 403);
  await call('finance/invoices', clerkSession.accessToken, { ...bill, quantity: 6 }, 409);
  await call('finance/invoices', clerkSession.accessToken, bill, 409);
  await call(
    'finance/budgets',
    approverSession.accessToken,
    { ...allowance, amount: 4500 },
    200,
    'PUT',
  );
  const bookedInvoice = await call('finance/invoices', clerkSession.accessToken, bill, 201);
  assert.deepEqual([bookedInvoice.match, bookedInvoice.amount], ['MATCHED', 4500]);
  await call('finance/invoices', clerkSession.accessToken, bill, 409);
  const invoicePath = 'finance/invoices/' + bookedInvoice.id;
  await call(invoicePath, clerkSession.accessToken, { status: 'APPROVED' }, 403, 'PATCH');
  await call(invoicePath, approverSession.accessToken, { status: 'APPROVED' }, 200, 'PATCH');
  const payment = { status: 'PAID', paymentReference: 'TRX-' + tag };
  await call(invoicePath, clerkSession.accessToken, payment, 403, 'PATCH');
  await call(invoicePath, approverSession.accessToken, payment, 403, 'PATCH');
  const settled = await call(invoicePath, token, payment, 200, 'PATCH');
  assert.equal(settled.status, 'PAID');
  const budgets = await call('finance/budgets?fiscalYear=' + fiscalYear, clerkSession.accessToken);
  const line = budgets.data.find((b) => b.costCentreId === centre.id);
  assert.deepEqual([line.spent, line.available], [4500, 0]);
  await call(
    'finance/cost-centres/' + centre.id,
    approverSession.accessToken,
    { active: false },
    200,
    'PATCH',
  );
  let settledNotices = false;
  for (let i = 0; i < 25 && !settledNotices; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', clerkSession.accessToken);
    const approverInbox = await call(
      'notification/notifications/inbox',
      approverSession.accessToken,
    );
    const ref = bookedInvoice.reference;
    settledNotices =
      logs.data.some((r) => r.action === 'finance.invoice_paid' && r.correlationId === ref) &&
      notices.data.some((r) => r.title === 'Invoice ' + ref + ' paid') &&
      approverInbox.data.some((r) => r.title === 'Invoice ' + ref + ' recorded');
    if (settledNotices) assert.ok(!JSON.stringify([logs, notices]).includes('INT-' + tag));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(settledNotices, 'finance audit and notifications');
  for (const grant of financeRoles)
    await call('authorization/assignments/revoke', token, grant, 201);
  console.log(
    'Passed finance budgets, invoice matching, approval, payment, audit and notifications',
  );
  // Visitors: an employee hosts, security officers approve and admit; denials take two officers
  // to lift, and identity numbers never leave the service.
  const guardRole = { userId: clerk.id, roleCode: 'SECURITY_OFFICER' };
  await call('authorization/assignments', token, guardRole, 201);
  await renew();
  const gate = await call(
    'visitor/sites',
    token,
    { code: 'IG-' + tag, name: 'Integration gate', location: 'Kigali' },
    201,
  );
  await call('visitor/sites', employeeToken, { code: 'X1', name: 'X', location: 'X' }, 403);
  const idNumber = 'NID' + tag + '77';
  const guest = {
    siteId: gate.id,
    visitorName: 'Integration guest',
    idType: 'NATIONAL_ID',
    idNumber,
    purpose: 'Meeting',
    startAt: hours(0.25),
    endAt: hours(2),
  };
  const stay = await call('visitor/visits', employeeToken, guest, 201);
  const barred = await call(
    'visitor/visits',
    employeeToken,
    { ...guest, idNumber: 'BAR' + tag, visitorName: 'Barred guest' },
    201,
  );
  await call('visitor/visits/pending', employeeToken, undefined, 403);
  const ban = await call(
    'visitor/denied',
    token,
    { idType: 'NATIONAL_ID', idNumber: 'BAR' + tag, name: 'Barred guest', reason: 'Test' },
    201,
  );
  await call(
    'visitor/visits/' + barred.id,
    clerkSession.accessToken,
    { status: 'APPROVED' },
    409,
    'PATCH',
  );
  await call('visitor/denied/' + ban.id, token, { active: false }, 403, 'PATCH');
  await call('visitor/denied/' + ban.id, clerkSession.accessToken, { active: false }, 200, 'PATCH');
  const stayPath = 'visitor/visits/' + stay.id;
  await call(stayPath, employeeToken, { status: 'APPROVED' }, 403, 'PATCH');
  await call(stayPath, token, { status: 'APPROVED' }, 200, 'PATCH');
  await call(
    stayPath,
    clerkSession.accessToken,
    { status: 'CHECKED_IN', badge: 'T-' + tag },
    200,
    'PATCH',
  );
  const present = await call('visitor/visits/on-site?siteId=' + gate.id, token);
  assert.deepEqual(
    present.data.map((v) => v.id),
    [stay.id],
  );
  await call(stayPath, token, { status: 'CHECKED_OUT' }, 200, 'PATCH');
  let admitted = false;
  for (let i = 0; i < 25 && !admitted; i++) {
    const logs = await call('audit/audit-logs', token);
    const notices = await call('notification/notifications/inbox', employeeToken);
    const guards = await call('notification/notifications/inbox', clerkSession.accessToken);
    const ref = stay.reference;
    admitted =
      logs.data.some((r) => r.action === 'visitor.visit_checked_out' && r.correlationId === ref) &&
      notices.data.some((r) => r.title === 'Your visitor for ' + ref + ' has arrived') &&
      guards.data.some((r) => r.title === 'Visit request ' + ref + ' submitted');
    if (admitted) assert.ok(!JSON.stringify([logs, notices, guards]).includes(idNumber));
    else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(admitted, 'visitor audit and notifications');
  await call('authorization/assignments/revoke', token, guardRole, 201);
  console.log(
    'Passed visitor approval, denied list, gate check-in and out, audit and notifications',
  );
  const challenge = await login(
    DEMO_USERS.find((u) => u.mfaEnabled),
    401,
  );
  assert.equal(challenge.error, 'MfaRequired');
  const verified = await call('auth/auth/mfa/verify', null, {
    mfaToken: challenge.mfaToken,
    code: DEMO_MFA_OTP,
  });
  assert.ok(verified.accessToken);
  await call(
    'auth/auth/mfa/verify',
    null,
    { mfaToken: challenge.mfaToken, code: DEMO_MFA_OTP },
    401,
  );
  const rotations = await Promise.all(
    [1, 2].map(async () => {
      const response = await fetch(url + '/api/svc/auth/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: admin.refreshToken }),
        signal: AbortSignal.timeout(10000),
      });
      return { status: response.status, result: await response.json() };
    }),
  );
  assert.deepEqual(rotations.map((r) => r.status).sort(), [200, 401]);
  const refreshed = rotations.find((r) => r.status === 200).result.data;
  await call('user/users/me', refreshed.accessToken);

  assert.ok(refreshed.refreshToken && refreshed.refreshToken !== admin.refreshToken);
  await call('auth/auth/logout', refreshed.accessToken, { refreshToken: refreshed.refreshToken });
  await call('auth/auth/refresh', null, { refreshToken: refreshed.refreshToken }, 401);
  for (const path of [
    'auth/auth/session-status',
    'user/users/me',
    'authorization/authorization/me/permissions',
    'audit/audit-logs',
    'notification/notifications/inbox',
    'personnel/personnel',
    'leave/leave-requests/me',
    'calendar/events',
    'training/enrollments/me',
    'performance/reviews/me',
    'recruitment/applications/me',
    'welfare/requests/me',
    'inventory/requests/me',
    'fleet/trips/me',
    'procurement/requisitions/me',
    'finance/invoices',
    'visitor/visits/me',
  ]) {
    await call(path, refreshed.accessToken, undefined, 401);
  }
  console.log(
    'Passed registration controls, MFA, single-use refresh and revocation on all services',
  );
}
