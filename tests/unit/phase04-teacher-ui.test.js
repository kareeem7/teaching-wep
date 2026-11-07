import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

import { filterStudents, paginate, describeDuplicates } from '../../public/assets/js/teacher/students.js';
import { filterEntities, splitByStatus, ENTITIES } from '../../public/assets/js/teacher/locations.js';
import { filterGroups, summarizeMembers, groupSlotsByDay } from '../../public/assets/js/teacher/groups.js';
import { ACTIONS, normalizePermissions, describeDiff } from '../../public/assets/js/teacher/assistants.js';

const STUDENTS = [
  { id: 's1', full_name: 'أحمد مليج', local_code: 'ML019001', phone_e164: '+201000000001', grade: 'أولى', status: 'pending_link' },
  { id: 's2', full_name: 'سارة شبين', local_code: 'SB026001', phone_e164: '+201000000002', grade: 'ثانية', status: 'active' },
  { id: 's3', full_name: 'أحمد ثالث', local_code: 'ML019002', phone_e164: null, grade: 'ثانية', status: 'archived' },
];

test('students: البحث يشمل الاسم والكود والهاتف', () => {
  assert.equal(filterStudents(STUDENTS, { q: 'شبين' }).length, 1);
  assert.equal(filterStudents(STUDENTS, { q: 'ML019002' }).length, 1);
  assert.equal(filterStudents(STUDENTS, { q: '1000000001' }).length, 1);
});

test('students: فلتر الحالة والصف مستقلان', () => {
  assert.equal(filterStudents(STUDENTS, { status: 'archived' }).length, 1);
  assert.equal(filterStudents(STUDENTS, { grade: 'ثانية' }).length, 2);
  assert.equal(filterStudents(STUDENTS, { grade: 'ثانية', status: 'active' }).length, 1);
});

test('students: الترقيم يعيد الصفحة وحدودها', () => {
  const slice = paginate(STUDENTS, 2, 2);
  assert.equal(slice.page, 2);
  assert.equal(slice.totalPages, 2);
  assert.equal(slice.totalRows, 3);
  assert.equal(slice.rows.length, 1);
  // صفحة خارج النطاق تُقيَّد بآخر صفحة بدل أن تفرغ
  assert.equal(paginate(STUDENTS, 99, 2).page, 2);
});

test('students: تنبيه التكرار يُقرأ ولا يستنتج دمجًا', () => {
  const text = describeDuplicates([
    { full_name: 'أحمد مليج', local_code: 'ML019001', reasons: ['same_phone'] },
  ]);
  assert.match(text, /نفس رقم الطالب/);
  assert.match(text, /ML019001/);
  assert.equal(describeDuplicates([]), '');
});

test('locations: الكيانات الثلاثة معرّفة كجداول مستقلة', () => {
  assert.deepEqual(Object.keys(ENTITIES).sort(), ['grades', 'locations', 'subjects']);
  assert.equal(ENTITIES.locations.table, 'locations');
});

test('locations: التصفية والأرشفة لا تحذف', () => {
  const rows = [
    { id: 'l1', name: 'مليج ٧', address: 'شبين', status: 'active' },
    { id: 'l2', name: 'شبين ٦', address: '', status: 'archived' },
  ];
  assert.equal(filterEntities(rows, { q: 'شبين' }).length, 2);
  const split = splitByStatus(rows);
  assert.equal(split.active.length, 1);
  assert.equal(split.archived.length, 1);
  assert.equal(split.active[0].status, 'active');
});

test('groups: الإجمالي الفريد لا يضاعف طالبًا في مجموعتين', () => {
  const summary = summarizeMembers([
    { group_id: 'g1', student_profile_id: 's1', left_at: null },
    { group_id: 'g2', student_profile_id: 's1', left_at: null },
    { group_id: 'g1', student_profile_id: 's2', left_at: null },
    { group_id: 'g1', student_profile_id: 's3', left_at: '2026-11-01T00:00:00Z' },
  ]);
  assert.equal(summary.uniqueStudents, 2);
  assert.equal(summary.activeMemberships, 3);
  assert.equal(summary.perGroup.g1, 2);
});

test('groups: المواعيد مجمّعة بترتيب الأسبوع', () => {
  const days = groupSlotsByDay([
    { weekday: 1, starts_at: '16:00', ends_at: '17:30' },
    { weekday: 0, starts_at: '10:00', ends_at: '11:00' },
  ]);
  assert.equal(days[0].label, 'السبت');
  assert.equal(days[1].label, 'الأحد');
  assert.equal(days[1].slots[0].starts_at, '16:00');
});

test('groups: تصفية المجموعات تشمل المادة والصف', () => {
  const groups = [
    { id: 'g1', name: 'مليج ٧', subject: 'رياضيات', grade: 'أولى', status: 'active' },
    { id: 'g2', name: 'شبين ٦', subject: 'علوم', grade: 'ثانية', status: 'archived' },
  ];
  assert.equal(filterGroups(groups, { q: 'رياضيات' }).length, 1);
  assert.equal(filterGroups(groups, { status: 'active' }).length, 1);
});

test('assistants: الأفعال مطابقة لقائمة الخادم العشرة', () => {
  assert.equal(ACTIONS.length, 10);
  const keys = ACTIONS.map((item) => item.key);
  assert.ok(keys.includes('groups:write'));
  assert.ok(keys.includes('students:read'));
});

test('assistants: فعل بلا مجموعات لا يُمنح', () => {
  const normalized = normalizePermissions({ 'groups:read': [], 'students:read': ['g1'], bogus: ['g1'] });
  assert.deepEqual(Object.keys(normalized), ['students:read']);
  assert.deepEqual(normalized['students:read'], ['g1']);
});

test('assistants: وصف الفرق يترجم الأفعال', () => {
  const text = describeDiff({ added: ['groups:read'], removed: ['exams:write'], changed: [] });
  assert.match(text, /يُضاف/);
  assert.match(text, /قراءة المجموعات/);
  assert.equal(describeDiff({}), 'لا تغيير في الصلاحيات.');
});

test('ملفات المرحلة ٠٤ الملزمة موجودة وغير فارغة', () => {
  const required = [
    'supabase/functions/students-register/index.js',
    'supabase/functions/groups-transfer/index.js',
    'supabase/functions/assistants-permissions/index.js',
    'public/pages/teacher/students.html',
    'public/pages/teacher/student-create.html',
    'public/pages/teacher/student-profile.html',
    'public/pages/teacher/locations.html',
    'public/pages/teacher/groups.html',
    'public/pages/teacher/group-detail.html',
    'public/pages/teacher/assistants.html',
    'public/pages/teacher/assistant-permissions.html',
    'public/assets/js/teacher/students.js',
    'public/assets/js/teacher/locations.js',
    'public/assets/js/teacher/groups.js',
    'public/assets/js/teacher/assistants.js',
    'tests/sql/students_groups_rls.test.sql',
    'tests/e2e/students-groups.spec.js',
    'tests/e2e/assistant-scope.spec.js',
  ];
  for (const path of required) {
    assert.ok(existsSync(path), `مفقود: ${path}`);
    assert.ok(readFileSync(path, 'utf8').length > 200, `فارغ أو شبه فارغ: ${path}`);
  }
});

test('صفحات المدرس لا تحمل أسرارًا ولا مسارات مطلقة', () => {
  const pages = [
    'students.html',
    'student-create.html',
    'student-profile.html',
    'locations.html',
    'groups.html',
    'group-detail.html',
    'assistants.html',
    'assistant-permissions.html',
  ];
  for (const page of pages) {
    const html = readFileSync(`public/pages/teacher/${page}`, 'utf8');
    assert.ok(!/service_role|sb_secret_|eyJhbGciOi/.test(html), `سرّ محتمل في ${page}`);
    assert.ok(!/https?:\/\/(localhost|127\.0\.0\.1)/.test(html), `مسار محلي في ${page}`);
    assert.ok(html.includes('data-role-label="مساحة المدرس"'), `وسم الدور مفقود في ${page}`);
  }
});
