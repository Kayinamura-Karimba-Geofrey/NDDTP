import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { recruitment } from './dist/recruitment.js';
import { database } from './dist/platform.js';
test('recruitment vacancies, applications, stage rules, hiring limits and privacy', async (t) => {
  const get = await fixture(t, recruitment, 'internal'.repeat(5));
  const db = await database(recruitment, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const hr = { sub: 'hr', email: 'hr@example.test', permissions: ['recruitment.manage'] };
  const officer = {
    sub: 'officer',
    email: 'officer@example.test',
    permissions: ['recruitment.manage'],
  };
  const staff = { sub: 'employee', email: 'Employee@Example.test' };
  const other = { sub: 'colleague', email: 'colleague@example.test' };
  const send = (path, body, claims = staff, method = 'POST') =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const json = async (response) => {
    assert.ok(response.ok, response.status + ' ' + (await response.clone().text()));
    return response.json();
  };
  const future = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const vacancy = {
    title: 'Analyst',
    department: 'IT',
    location: 'Kigali',
    positions: 1,
    closingDate: future,
  };

  assert.equal((await send('/vacancies', vacancy)).status, 403);
  assert.equal(
    (await send('/vacancies', { ...vacancy, closingDate: '2020-01-01' }, hr)).status,
    400,
  );
  assert.equal((await send('/vacancies', { ...vacancy, positions: 0 }, hr)).status, 400);
  assert.equal((await send('/vacancies', { ...vacancy, employmentType: 'Gig' }, hr)).status, 400);
  const post = await json(await send('/vacancies', { ...vacancy, status: 'FILLED' }, hr));
  assert.equal(post.status, 'OPEN');
  assert.match(post.reference, /^VAC-/);
  const open = await json(await get('/vacancies', staff));
  assert.ok(open.data.some((v) => v.id === post.id && v.hiredCount === 0));

  // Employees apply as themselves; only recruiters record external candidates.
  const mine = await json(
    await send('/applications', {
      vacancyId: post.id,
      coverNote: 'Keen',
      userId: 'hr',
      stage: 'HIRED',
    }),
  );
  assert.equal(mine.stage, 'APPLIED');
  assert.equal(mine.source, 'INTERNAL');
  assert.equal(mine.candidateEmail, undefined);
  assert.equal((await send('/applications', { vacancyId: post.id })).status, 409);
  const outsider = {
    vacancyId: post.id,
    candidateName: 'Ann Outside',
    candidateEmail: 'ann@example.test',
  };
  assert.equal((await send('/applications', outsider)).status, 403);
  assert.equal(
    (await send('/applications', { ...outsider, candidateEmail: 'bad' }, hr)).status,
    400,
  );
  assert.equal(
    (await send('/applications', { ...outsider, candidateEmail: 'EMPLOYEE@example.test' }, hr))
      .status,
    409,
  );
  const ext = await json(
    await send('/applications', { ...outsider, candidatePhone: '+250700000000' }, hr),
  );
  assert.deepEqual(
    [ext.source, ext.userId, ext.candidatePhone],
    ['EXTERNAL', null, '+250700000000'],
  );
  const own = await json(await send('/applications', { vacancyId: post.id }, officer));

  // The pipeline and contact details are for recruiters only.
  assert.equal((await get('/applications', staff)).status, 403);
  assert.equal((await json(await get('/applications?vacancyId=' + post.id, hr))).meta.total, 3);
  assert.equal((await json(await get('/applications/me', other))).meta.total, 0);

  const move = (id, stage, claims = hr, note) =>
    send('/applications/' + id + '/stage', { stage, note }, claims, 'PATCH');
  assert.equal((await move(mine.id, 'SCREENING', staff)).status, 403);
  assert.equal((await move(mine.id, 'SCREENING', other)).status, 404);
  assert.equal((await move(own.id, 'SCREENING', officer)).status, 403);
  assert.equal((await move(mine.id, 'OFFER')).status, 409);
  assert.equal((await move(mine.id, 'PROMOTED')).status, 400);
  assert.equal((await move(ext.id, 'WITHDRAWN', staff)).status, 404);
  assert.equal((await move(mine.id, 'WITHDRAWN', hr)).status, 403);
  await json(await move(mine.id, 'SCREENING', hr, 'Strong CV'));
  await json(await move(ext.id, 'SCREENING'));
  for (const stage of ['INTERVIEW', 'OFFER']) {
    await json(await move(mine.id, stage));
    await json(await move(ext.id, stage));
  }

  // One position: two simultaneous hires, exactly one succeeds and the vacancy fills.
  const hires = await Promise.all([move(mine.id, 'HIRED', hr), move(ext.id, 'HIRED', officer)]);
  assert.deepEqual(hires.map((r) => r.status).sort(), [200, 409]);
  const filled = await json(await get('/vacancies?status=ALL', hr));
  const state = filled.data.find((v) => v.id === post.id);
  assert.deepEqual([state.status, state.hiredCount], ['FILLED', 1]);
  assert.equal((await get('/vacancies', staff)).status, 200);
  assert.ok(!(await json(await get('/vacancies', staff))).data.some((v) => v.id === post.id));
  assert.equal((await send('/vacancies/' + post.id, { status: 'OPEN' }, hr, 'PATCH')).status, 409);
  assert.equal((await send('/applications', { vacancyId: post.id }, other)).status, 409);
  const loser = hires[0].ok ? ext : mine;
  await json(await move(loser.id, 'REJECTED', hires[0].ok ? hr : officer, 'Position filled'));
  assert.equal((await move(loser.id, 'SCREENING')).status, 409);
  assert.equal((await json(await move(own.id, 'WITHDRAWN', officer))).stage, 'WITHDRAWN');

  // Applicants see their history but not recruiters' notes.
  const trail = await json(await get('/applications/' + mine.id + '/history', staff));
  assert.deepEqual(trail.map((h) => h.toStage).slice(0, 4), [
    'APPLIED',
    'SCREENING',
    'INTERVIEW',
    'OFFER',
  ]);
  assert.ok(trail.every((h) => h.note === ''));
  const full = await json(await get('/applications/' + mine.id + '/history', hr));
  assert.equal(full[1].note, 'Strong CV');
  assert.equal((await get('/applications/' + mine.id + '/history', other)).status, 404);

  // Closing stops applications; reopening allows them again.
  const second = await json(await send('/vacancies', { ...vacancy, positions: 2 }, hr));
  assert.equal(
    (await send('/vacancies/' + second.id, { status: 'CLOSED' }, staff, 'PATCH')).status,
    403,
  );
  await json(await send('/vacancies/' + second.id, { status: 'CLOSED' }, hr, 'PATCH'));
  assert.equal((await send('/applications', { vacancyId: second.id }, other)).status, 409);
  await json(await send('/vacancies/' + second.id, { status: 'OPEN' }, hr, 'PATCH'));
  assert.equal((await send('/applications', { vacancyId: second.id }, other)).status, 201);

  const recorded = await db.query('SELECT action,owner FROM recruitment_events ORDER BY sequence');
  const actions = recorded.map((e) => e.action);
  assert.equal(actions.filter((a) => a === 'vacancy_filled').length, 1);
  assert.equal(actions.filter((a) => a === 'application_hired').length, 1);
  assert.ok(
    recorded
      .filter((e) => e.action.startsWith('application_'))
      .every((e) => e.owner === null || ['employee', 'officer', 'colleague'].includes(e.owner)),
  );
  assert.equal(recorded.find((e) => e.action === 'vacancy_opened').owner, null);
});
