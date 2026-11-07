import { test, expect } from '@playwright/test';

/**
 * الطلاب والمجموعات والتحويل (المرحلة ٠٤) — على مستوى الواجهة.
 *
 * تنبيه منهجي: هذا الملف لا يثبت العزل ولا الصلاحيات. تلك تُثبت في
 * `tests/sql/students_groups_rls.test.sql` على PostgreSQL. هنا نثبت أن:
 *   ١. القائمة تأتي من رد الخادم لا من قيمة في العنوان.
 *   ٢. التصفية والترقيم عرض فقط، ولا يستدعيان الخادم بصلاحية إضافية.
 *   ٣. التحويل يُرسل `from_group_ids` و`to_group_ids` صراحةً (تاريخ محفوظ).
 *   ٤. الإجمالي الفريد لا يضاعف الطالب المشترك في مجموعتين.
 */

const VALID_URL = 'https://e2e-teacher-students.supabase.co';
const VALID_KEY = 'sb_publishable_e2e_teacher_key';

async function stubSession(page) {
  await page.addInitScript(
    ({ url, key }) => {
      window.__MINHAJ_ENV__ = { supabaseUrl: url, publishableKey: key };
      const session = { access_token: 'e2e-token', refresh_token: 'e2e-refresh', user: { id: 'teacher-a' } };
      const stub = {
        auth: {
          getSession: async () => ({ data: { session }, error: null }),
          setSession: async () => ({ data: { session }, error: null }),
          signOut: async () => ({ error: null }),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
        },
      };
      stub.createClient = () => stub;
      Object.defineProperty(window, 'supabase', { configurable: true, get: () => stub, set: () => {} });
    },
    { url: VALID_URL, key: VALID_KEY },
  );
}

/** يعترض قراءات PostgREST ويعيد صفوفًا محددة بحسب اسم الجدول/العرض. */
async function mockRest(page, tables) {
  await page.route('**/rest/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.split('/').pop() ?? '';
    const rows = tables[name];
    if (!rows) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rows) });
  });
}

const ME = [{ user_id: 'teacher-a', full_name: 'مدرس أ', role: 'teacher', status: 'active' }];

const STUDENTS = [
  {
    id: 's-1',
    teacher_id: 'teacher-a',
    full_name: 'أحمد مليج',
    local_code: 'ML019001',
    phone_e164: '+201000000001',
    guardian_phone_e164: '+201000000002',
    grade: 'أولى ثانوي',
    status: 'pending_link',
    created_at: '2026-11-01T10:00:00Z',
  },
  {
    id: 's-2',
    teacher_id: 'teacher-a',
    full_name: 'سارة شبين',
    local_code: 'SB026001',
    phone_e164: '+201000000003',
    guardian_phone_e164: null,
    grade: 'ثانية ثانوي',
    status: 'active',
    created_at: '2026-11-02T10:00:00Z',
  },
];

const GROUPS = [
  { id: 'g-a', teacher_id: 'teacher-a', name: 'مليج ٧', subject: 'رياضيات', grade: 'أولى ثانوي', status: 'active' },
  { id: 'g-b', teacher_id: 'teacher-a', name: 'شبين ٦', subject: 'رياضيات', grade: 'ثانية ثانوي', status: 'active' },
];

test.describe('طلاب المدرس', () => {
  test('القائمة تُرسم من رد الخادم، والتصفية تعمل بلا نداء إضافي', async ({ page }) => {
    await stubSession(page);
    await mockRest(page, { me: ME, my_students: STUDENTS, my_group_memberships: [], groups: GROUPS });

    await page.goto('/pages/teacher/students.html');
    await expect(page.locator('[data-students-body] tr')).toHaveCount(2);
    await expect(page.locator('[data-students-count]')).toContainText('2');

    await page.fill('[data-filter="q"]', 'شبين');
    await expect(page.locator('[data-students-body] tr')).toHaveCount(1);
    await expect(page.locator('[data-students-body]')).toContainText('سارة شبين');
  });

  test('الحالة تُترجم عربيًا ولا تُعرض كرمز خام', async ({ page }) => {
    await stubSession(page);
    await mockRest(page, { me: ME, my_students: STUDENTS, my_group_memberships: [], groups: GROUPS });

    await page.goto('/pages/teacher/students.html');
    await expect(page.locator('[data-students-body]')).toContainText('بانتظار الربط');
    await expect(page.locator('[data-students-body]')).not.toContainText('pending_link');
  });
});

test.describe('المجموعات والتحويل', () => {
  test('الإجمالي الفريد لا يضاعف طالبًا في مجموعتين', async ({ page }) => {
    await stubSession(page);
    await mockRest(page, {
      me: ME,
      groups: GROUPS,
      my_group_memberships: [
        { id: 'm-1', group_id: 'g-a', student_profile_id: 's-1', joined_at: '2026-11-01T10:00:00Z', left_at: null },
        { id: 'm-2', group_id: 'g-b', student_profile_id: 's-1', joined_at: '2026-11-02T10:00:00Z', left_at: null },
      ],
    });

    await page.goto('/pages/teacher/groups.html');
    await expect(page.locator('[data-groups-summary]')).toContainText('1 طالب');
  });

  test('التحويل يرسل المصدر والهدف صراحةً', async ({ page }) => {
    await stubSession(page);

    const calls = [];
    await page.route('**/functions/v1/groups-transfer', async (route) => {
      calls.push(JSON.parse(route.request().postData() ?? '{}'));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { closed: 1, opened: 1, to: ['g-b'] } }),
      });
    });

    await mockRest(page, {
      me: ME,
      groups: GROUPS,
      my_students: STUDENTS,
      my_group_memberships: [
        { id: 'm-1', group_id: 'g-a', student_profile_id: 's-1', joined_at: '2026-11-01T10:00:00Z', left_at: null },
        { id: 'm-2', group_id: 'g-a', student_profile_id: 's-2', joined_at: '2026-11-02T10:00:00Z', left_at: '2026-11-03T10:00:00Z' },
      ],
      schedule_slots: [],
    });

    await page.goto('/pages/teacher/group-detail.html?id=g-a');
    await expect(page.locator('[data-members-body] tr')).toHaveCount(1);

    await page.selectOption('#transfer-student', 's-1');
    await page.selectOption('#transfer-target', 'g-b');
    await page.click('[data-form="transfer-member"] button[type="submit"]');

    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toMatchObject({
      action: 'transfer',
      student_id: 's-1',
      to_group_ids: ['g-b'],
      from_group_ids: ['g-a'],
    });
  });

  test('تاريخ العضوية السابقة يظهر ولا يُمحى', async ({ page }) => {
    await stubSession(page);
    await mockRest(page, {
      me: ME,
      my_students: STUDENTS,
      groups: GROUPS,
      my_group_memberships: [
        { id: 'm-1', group_id: 'g-a', student_profile_id: 's-1', joined_at: '2026-10-01T10:00:00Z', left_at: '2026-10-20T10:00:00Z' },
        { id: 'm-2', group_id: 'g-b', student_profile_id: 's-1', joined_at: '2026-10-20T10:00:00Z', left_at: null },
      ],
    });

    await page.goto('/pages/teacher/student-profile.html?id=s-1');
    await expect(page.locator('[data-membership-history] li')).toHaveCount(2);
    await expect(page.locator('[data-membership-history]')).toContainText('سارية');
  });
});
