import { test, expect } from '@playwright/test';

/**
 * نطاق المساعد وصلاحياته (المرحلة ٠٤) — على مستوى الواجهة.
 *
 * ما لا يثبته هذا الملف: فرض النطاق. الفرض في `0014`/`0017` ويُختبر في
 * `tests/sql/students_groups_rls.test.sql` (مساعد بمجموعة A يُرفض على B بـ42501).
 *
 * ما يثبته:
 *   ١. صفحة الصلاحيات تعرض فقط المساعد العائد من الخادم.
 *   ٢. «مراجعة قبل الحفظ» لا تحفظ شيئًا: نداء preview فقط.
 *   ٣. الحفظ يرسل نفس الشكل الذي عُرض في المعاينة.
 *   ٤. السحب بلا سبب يُمنع في الواجهة قبل أي نداء.
 */

const VALID_URL = 'https://e2e-assistant-scope.supabase.co';
const VALID_KEY = 'sb_publishable_e2e_assistant_key';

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

async function mockRest(page, tables) {
  await page.route('**/rest/v1/**', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(tables[name] ?? []),
    });
  });
}

const ME = [{ user_id: 'teacher-a', full_name: 'مدرس أ', role: 'teacher', status: 'active' }];
const GROUPS = [
  { id: 'g-a', teacher_id: 'teacher-a', name: 'مليج ٧', status: 'active' },
  { id: 'g-b', teacher_id: 'teacher-a', name: 'شبين ٦', status: 'active' },
];
const ASSISTANTS = [
  {
    membership_id: 'mem-1',
    teacher_id: 'teacher-a',
    user_id: 'assistant-1',
    full_name: 'مساعد أول',
    phone_last4: '1234',
    role_in_workspace: 'assistant',
    status: 'active',
    created_at: '2026-11-01T10:00:00Z',
    permissions: { 'students:read': ['g-a'] },
  },
];

test.describe('قائمة المساعدين', () => {
  test('تعرض الصلاحيات المختصرة كما عادت من الخادم', async ({ page }) => {
    await stubSession(page);
    await mockRest(page, { me: ME, my_assistants: ASSISTANTS, groups: GROUPS });

    await page.goto('/pages/teacher/assistants.html');
    await expect(page.locator('[data-assistants-body] tr')).toHaveCount(1);
    await expect(page.locator('[data-assistants-body]')).toContainText('قراءة الطلاب');
    await expect(page.locator('[data-assistants-body]')).toContainText('نشط');
  });
});

test.describe('صلاحيات المساعد', () => {
  test('المعاينة لا تحفظ: نداء preview فقط', async ({ page }) => {
    await stubSession(page);

    const calls = [];
    await page.route('**/functions/v1/assistants-permissions', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}');
      calls.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data:
            body.action === 'preview'
              ? { membership_id: 'mem-1', added: ['groups:read'], removed: [], changed: [] }
              : { membership_id: 'mem-1', actions_count: 2 },
        }),
      });
    });

    await mockRest(page, { me: ME, my_assistants: ASSISTANTS, groups: GROUPS });

    await page.goto('/pages/teacher/assistant-permissions.html?id=mem-1');
    await expect(page.locator('[data-assistant-name]')).toHaveText('مساعد أول');

    await page.check('[data-action-key="groups:read"]');
    await page.check('[data-group-for="groups:read"][value="g-b"]');
    await page.click('[data-action="preview"]');

    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].action).toBe('preview');
    expect(calls[0].permissions).toMatchObject({ 'groups:read': ['g-b'] });
    await expect(page.locator('[data-preview-result]')).toContainText('يُضاف');
  });

  test('الحفظ يرسل نفس الصلاحيات المختارة', async ({ page }) => {
    await stubSession(page);

    const calls = [];
    await page.route('**/functions/v1/assistants-permissions', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}');
      calls.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { membership_id: 'mem-1', actions_count: 1 } }),
      });
    });

    await mockRest(page, { me: ME, my_assistants: ASSISTANTS, groups: GROUPS });

    await page.goto('/pages/teacher/assistant-permissions.html?id=mem-1');
    await page.check('[data-action-key="groups:write"]');
    await page.check('[data-group-for="groups:write"][value="g-a"]');
    await page.click('[data-action="save"]');

    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ action: 'set', membership_id: 'mem-1' });
    expect(calls[0].permissions).toEqual({ 'groups:write': ['g-a'] });
  });

  test('السحب بلا سبب يُمنع في الواجهة قبل أي نداء', async ({ page }) => {
    await stubSession(page);

    let called = false;
    await page.route('**/functions/v1/assistants-permissions', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}');
      if (body.action === 'set-status') called = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: {} }) });
    });

    await mockRest(page, { me: ME, my_assistants: ASSISTANTS, groups: GROUPS });

    await page.goto('/pages/teacher/assistant-permissions.html?id=mem-1');
    await page.selectOption('#status-select', 'revoked');
    await page.fill('#status-reason', 'لا');
    await page.click('[data-form="assistant-status"] button[type="submit"]');

    await expect(page.locator('[data-form="assistant-status"] [data-form-error]')).toBeVisible();
    expect(called).toBe(false);
  });
});
