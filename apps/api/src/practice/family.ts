// The mock's family: Mum, Dad, Gran, Ollie and Jamie on a school night, with YouTube, Roblox and
// Minecraft, a tea pause, the week's allowance, jobs, and what the mock's Approvals screen waits on.
// The names are the mock's placeholders, never anyone real. The dev server and the end-to-end tests
// seed it (apps/api/dev), and so does the practice server (ADR 0033), which is why it lives here.
import {
  allowances,
  challengeTicks,
  completions,
  devices,
  familyChallenges,
  goals,
  grants,
  households,
  ideas,
  overrides,
  parentScreenTime,
  people,
  policies,
  reductionPlans,
  requests,
  schedules,
  serviceGroupMembers,
  serviceGroups,
  services,
  settings,
  tasks,
  usageMinutes,
  type Db,
} from '@family-time/db';
import { postgresLedger } from '@family-time/ledger';
import { eq } from 'drizzle-orm';

/** The mock's Monday, 18:32 in London. */
export const MOCK_MOMENT = '2026-10-26T18:32:00Z';

const at = (hhmm: string) => new Date(`2026-10-26T${hhmm}:00Z`);

export async function seedDemo(db: Db, origin: string, familyName = 'The demo family') {
  const [hh] = await db.insert(households).values({ name: familyName, timezone: 'Europe/London' }).returning();
  const householdId = hh!.id;
  await db.insert(settings).values({ householdId, key: 'public_origin', value: origin });
  const [mum] = await db.insert(people).values({ householdId, displayName: 'Mum', role: 'owner' }).returning();
  const [dad] = await db.insert(people).values({ householdId, displayName: 'Dad', role: 'parent' }).returning();
  const [gran] = await db.insert(people).values({ householdId, displayName: 'Gran', role: 'carer' }).returning();
  // Ollie joined two weeks before the mock's Monday, so the pilot measures have weeks to show.
  const [ollie] = await db.insert(people).values({ householdId, displayName: 'Ollie', role: 'child', pronouns: 'he', createdAt: new Date('2026-10-12T09:00:00Z') }).returning();
  const [jamie] = await db.insert(people).values({ householdId, displayName: 'Jamie', role: 'child', pronouns: 'she' }).returning();

  const [youtube] = await db
    .insert(services)
    .values({ householdId, name: 'YouTube', icon: 'video', source: 'adguard', adguardId: 'youtube', domains: ['youtube.com', 'googlevideo.com', 'ytimg.com'] })
    .returning();
  const [roblox] = await db.insert(services).values({ householdId, name: 'Roblox', icon: 'pad', source: 'adguard', adguardId: 'roblox', domains: ['roblox.com', 'rbxcdn.com'] }).returning();
  const [minecraft] = await db.insert(services).values({ householdId, name: 'Minecraft', icon: 'cube', source: 'custom', domains: ['minecraft.net', 'mojang.com'] }).returning();
  const [video] = await db.insert(serviceGroups).values({ householdId, name: 'Video' }).returning();
  const [games] = await db.insert(serviceGroups).values({ householdId, name: 'Games' }).returning();
  await db.insert(serviceGroupMembers).values([
    { groupId: video!.id, serviceId: youtube!.id },
    { groupId: games!.id, serviceId: roblox!.id },
    { groupId: games!.id, serviceId: minecraft!.id },
  ]);
  for (const child of [ollie!, jamie!]) {
    await db.insert(policies).values([
      { childId: child.id, groupId: video!.id, defaultState: 'blocked' },
      { childId: child.id, groupId: games!.id, defaultState: 'blocked' },
    ]);
  }
  await db.insert(schedules).values([
    {
      householdId,
      name: 'School night',
      weekdays: [1, 2, 3, 4, 5],
      blocks: [
        { type: 'school', start: '08:30', end: '15:30' },
        { type: 'free', start: '15:30', end: '17:30' },
        { type: 'pause', start: '17:30', end: '18:15', label: 'Tea' },
        { type: 'free', start: '18:15', end: '19:30' },
        { type: 'wind-down', start: '19:30', end: '20:30' },
        { type: 'bed', start: '20:30', end: '07:00' },
      ],
    },
    {
      householdId,
      name: 'Weekend',
      weekdays: [0, 6],
      blocks: [
        { type: 'free', start: '08:00', end: '12:30' },
        { type: 'pause', start: '12:30', end: '13:15', label: 'Lunch' },
        { type: 'free', start: '13:15', end: '19:30' },
        { type: 'wind-down', start: '19:30', end: '20:30' },
        { type: 'bed', start: '20:30', end: '08:00' },
      ],
    },
  ]);
  const [ipad] = await db
    .insert(devices)
    .values([
      { householdId, childId: ollie!.id, label: "Ollie's iPad", type: 'ipad', adguardName: 'ft-ollie-ipad', identifiers: ['192.168.1.50'] },
      { householdId, childId: jamie!.id, label: "Jamie's laptop", type: 'laptop', adguardName: 'ft-jamie-laptop', identifiers: ['192.168.1.51'] },
    ])
    .returning();

  // Last week's use, for the pilot measures: YouTube after school, Roblox at the weekend, and a few
  // minutes after bedtime one night. Minutes only, as the usage reader keeps them.
  const used: { deviceId: string; serviceId: string; minute: Date; queries: number }[] = [];
  const minutesOf = (day: number, hhmm: string, n: number, serviceId: string) => {
    const start = new Date(`2026-10-${String(day).padStart(2, '0')}T${hhmm}:00Z`).getTime();
    for (let i = 0; i < n; i++) used.push({ deviceId: ipad!.id, serviceId, minute: new Date(start + i * 60_000), queries: 5 });
  };
  for (const day of [19, 20, 21, 22, 23]) minutesOf(day, '15:00', 35, youtube!.id);
  for (const day of [24, 25]) minutesOf(day, '10:00', 50, roblox!.id);
  minutesOf(22, '19:40', 6, youtube!.id);
  await db.insert(usageMinutes).values(used);

  // The night's backup, as backup.sh records it.
  await db.insert(settings).values({ householdId, key: 'last_backup', value: { at: '2026-10-26T02:31:12.000Z', ok: true, lastOkAt: '2026-10-26T02:31:12.000Z', bytes: 1_843_200, snapshot: '4f9c2a1e7b30', problem: null } });

  // What the mock shows at 18:32: Dad allowed Minecraft at 17:58, and Ollie planned YouTube at 18:30.
  await db.insert(overrides).values({
    householdId,
    childId: ollie!.id,
    targetKind: 'service',
    targetId: minecraft!.id,
    type: 'allow',
    startsAt: at('17:58'),
    endsAt: at('19:30'),
    countsAgainstAllowance: false,
    createdBy: dad!.id,
    createdAt: at('17:58'),
  });
  const [youtubeGrant] = await db
    .insert(grants)
    .values({
      householdId,
      childId: ollie!.id,
      targetKind: 'service',
      targetId: youtube!.id,
      startsAt: at('18:30'),
      endsAt: at('19:00'),
      source: 'planned',
      status: 'active',
      createdAt: at('16:10'),
    })
    .returning();
  return { householdId, mum: mum!, dad: dad!, gran: gran!, ollie: ollie!, jamie: jamie!, roblox: roblox!, youtubeGrant: youtubeGrant! };
}

interface Family {
  householdId: string;
  mum: { id: string };
  dad: { id: string };
  ollie: { id: string };
  jamie: { id: string };
}

const on = (iso: string) => new Date(iso);

/**
 * The mock's economy: the week's allowance with 5 h 30 left, last week's 20p bonus, a reduction
 * plan, a savings goal, jobs, the three things Approvals waits on, and the family's challenge.
 */
export async function seedDemoEconomy(db: Db, family: Family, ids: { roblox: string; youtubeGrant: string }) {
  const { householdId, mum, dad, ollie, jamie } = family;
  const ledger = postgresLedger(db);
  await db.update(households).set({ pilotPhase: 'taper' }).where(eq(households.id, householdId));
  await db.insert(allowances).values([
    { childId: ollie.id, weeklyMinutes: 420 },
    { childId: jamie.id, weeklyMinutes: 420 },
  ]);
  await db.insert(reductionPlans).values({ childId: ollie.id, stepMinutes: 30, everyWeeks: 4, floorMinutes: 300, nextStepOn: '2026-11-08' });
  // Set before the demo's history, so the pocket money earned since counts towards it.
  await db.insert(goals).values({ childId: ollie.id, title: 'bike lights', targetPence: 300, createdAt: new Date('2026-10-01T09:00:00Z') });

  const job = (title: string, picture: string, rewardType: 'money' | 'flex' | 'time' | 'praise', amount: number, extra: Partial<typeof tasks.$inferInsert> = {}) =>
    db
      .insert(tasks)
      .values({ householdId, title, picture, rewardType, amount, createdBy: mum.id, ...extra })
      .returning()
      .then((r) => r[0]!);
  const dishes = await job('Emptied the dishwasher', 'dishes', 'money', 50, { needsPhoto: true });
  const tidy = await job('Tidied the bedroom', 'bed', 'flex', 20);
  await job('Read for half an hour', 'book', 'time', 15);
  const lego = await job('Built something with LEGO', 'lego', 'praise', 0);
  await job('Put the bins out', 'bin', 'money', 30, { recurrence: { kind: 'weekly', weekdays: [2, 5] } });

  const base = { householdId, childId: ollie.id };
  // Last week: 7 h, 6 h used, closed with 1 h left: 20p.
  await ledger.allocateAllowance({ ...base, ref: `allowance:${ollie.id}:2026-10-18`, reason: "This week's time", at: on('2026-10-18T17:00:00Z'), minutes: 420, data: { week: '2026-10-18' } });
  await ledger.spendTime({ ...base, ref: 'seed:last-week', reason: 'Planned screen time', at: on('2026-10-22T16:00:00Z'), minutes: 360 });
  await ledger.award({ ...base, ref: 'seed:dishes-last-week', reason: 'Emptied the dishwasher', at: on('2026-10-21T17:00:00Z'), by: mum.id, currency: 'MONEY', amount: 50 });
  await ledger.closeWeek({ ...base, ref: `close:${ollie.id}:2026-10-18`, reason: 'Unused time, week of 18 October', at: on('2026-10-25T18:00:00Z'), bonus: { pencePerBlock: 10, weeklyCapPence: 100 }, data: { week: '2026-10-18' } });
  // This week: 7 h, an hour on Sunday, and YouTube planned for 18:30.
  await ledger.allocateAllowance({ ...base, ref: `allowance:${ollie.id}:2026-10-25`, reason: "This week's time", at: on('2026-10-25T18:00:00Z'), minutes: 420, data: { week: '2026-10-25' } });
  await ledger.spendTime({ ...base, ref: 'seed:sunday', reason: 'Planned screen time', at: on('2026-10-25T18:30:00Z'), minutes: 60 });
  await ledger.spendTime({ ...base, ref: `grant:${ids.youtubeGrant}`, reason: 'Planned screen time', at: at('16:10'), minutes: 30, data: { grantId: ids.youtubeGrant } });
  const [approvedTidy] = await db.insert(completions).values({ taskId: tidy.id, childId: ollie.id, loggedAt: on('2026-10-25T10:00:00Z'), status: 'approved', note: 'Thank you', decidedBy: mum.id, decidedAt: on('2026-10-25T10:30:00Z') }).returning();
  await ledger.award({ ...base, ref: `completion:${approvedTidy!.id}:seed`, reason: 'Tidied the bedroom', at: on('2026-10-25T10:30:00Z'), by: mum.id, currency: 'FLEX', amount: 20 });
  await ledger.allocateAllowance({ householdId, childId: jamie.id, ref: `allowance:${jamie.id}:2026-10-25`, reason: "This week's time", at: on('2026-10-25T18:00:00Z'), minutes: 420, data: { week: '2026-10-25' } });

  // Waiting for Mum, as in the mock.
  await db.insert(completions).values([
    { taskId: dishes.id, childId: ollie.id, loggedAt: at('17:05') },
    { taskId: lego.id, childId: ollie.id, loggedAt: at('16:20') },
  ]);
  await db.insert(requests).values({ childId: ollie.id, targetKind: 'service', targetId: ids.roblox, startsAt: at('19:00'), minutes: 30, detail: 'Can I play Roblox with Jamie at 19:00?', askedAt: at('18:20') });

  // The whole family: the parents' own screen time, and screen-free tea twice so far this week.
  await db.insert(parentScreenTime).values([
    { personId: dad.id, week: '2026-10-25', minutes: 270, updatedAt: on('2026-10-26T08:00:00Z') },
    { personId: dad.id, week: '2026-10-18', minutes: 330, updatedAt: on('2026-10-19T08:00:00Z') },
    { personId: mum.id, week: '2026-10-18', minutes: 240, updatedAt: on('2026-10-19T08:00:00Z') },
  ]);
  const [tea] = await db.insert(familyChallenges).values({ householdId, title: 'Screen-free tea', target: 5, week: '2026-10-25', createdBy: mum.id, createdAt: on('2026-10-25T18:30:00Z') }).returning();
  await db.insert(challengeTicks).values([
    { challengeId: tea!.id, byPersonId: ollie.id, at: on('2026-10-25T18:45:00Z') },
    { challengeId: tea!.id, byPersonId: mum.id, at: at('17:50') },
  ]);
}

/** Ollie's own ideas, from the mock. */
export async function seedDemoIdeas(db: Db, ollieId: string) {
  await db.insert(ideas).values([
    { childId: ollieId, text: 'Trampoline tricks', picture: 'ball' },
    { childId: ollieId, text: 'Build a den', picture: 'tent' },
    { childId: ollieId, text: 'Draw a comic', picture: 'pencil' },
    { childId: ollieId, text: 'Kick-ups', picture: 'ball' },
  ]);
}
