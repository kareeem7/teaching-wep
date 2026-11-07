-- =====================================================================
--  students_groups_rls.test.sql — اختبارات المرحلة ٠٤ (pgTAP)
--
--  التشغيل على نسخة معزولة (اختبار/تطوير فقط):
--    psql "$DEV_DATABASE_URL" -f tests/sql/students_groups_rls.test.sql
--
--  ما يُثبته هذا الملف — بأدلة تنفيذية لا بقراءة الكود:
--    • H-01: المدرس المالك يرى موارده (عضوية المالك مضمونة، لا مُصنَّعة هنا).
--    • عزل المساحات على الجداول الجديدة (أماكن/مجموعات/طلاب).
--    • نطاق المساعد: يرى طالب مجموعته ولا يرى طالب مجموعة أخرى.
--    • التحويل: يغلق العضوية بتاريخها ويفتح الجديدة؛ الصفوف التاريخية تبقى.
--    • الأرشفة: تُغلق العضويات ولا تحذف شيئًا.
--    • M-05: الكتابة المباشرة على ملفات الطلاب من المتصفح ممنوعة.
--    • التكرار تنبيه بلا دمج.
--
--  ملاحظة: هذا الملف ينشئ مستخدمي `auth.users` اصطناعيين داخل معاملة واحدة
--  تُلغى بالكامل في النهاية (rollback) ⇒ لا بيانات متبقية.
-- =====================================================================

begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions, app, pg_temp;

select plan(14);

-- ---------- بنية اختبارية ----------
create temp table ids (k text primary key, v uuid);
grant all on ids to authenticated, anon;

insert into auth.users (id, email) values
  ('11111111-0000-4000-8000-000000000001', 't1@example.test'),
  ('11111111-0000-4000-8000-000000000002', 't2@example.test'),
  ('11111111-0000-4000-8000-000000000003', 'as@example.test');

insert into app.profiles (user_id, full_name, role, status) values
  ('11111111-0000-4000-8000-000000000001', 'مدرس أول', 'teacher', 'active'),
  ('11111111-0000-4000-8000-000000000002', 'مدرس ثانٍ', 'teacher', 'active'),
  ('11111111-0000-4000-8000-000000000003', 'مساعد', 'assistant', 'active');

-- المدرسان: المُشغِّل في 0016 يجب أن يُنشئ عضوية المالك تلقائيًا.
insert into app.teachers (teacher_id) values
  ('11111111-0000-4000-8000-000000000001'),
  ('11111111-0000-4000-8000-000000000002');

insert into public.locations (teacher_id, name) values
  ('11111111-0000-4000-8000-000000000001', 'مليج ٧'),
  ('11111111-0000-4000-8000-000000000002', 'شبين ٦');

insert into public.groups (id, teacher_id, name) values
  ('22222222-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000001', 'مجموعة أ'),
  ('22222222-0000-4000-8000-000000000002', '11111111-0000-4000-8000-000000000001', 'مجموعة ب');

insert into app.student_profiles (id, teacher_id, full_name, local_code, guardian_phone_e164) values
  ('33333333-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000001', 'طالب في أ', 'AA000001', '+201000000001'),
  ('33333333-0000-4000-8000-000000000002', '11111111-0000-4000-8000-000000000001', 'طالب في ب', 'AA000002', '+201000000002');

insert into public.group_memberships (group_id, student_profile_id) values
  ('22222222-0000-4000-8000-000000000001', '33333333-0000-4000-8000-000000000001'),
  ('22222222-0000-4000-8000-000000000002', '33333333-0000-4000-8000-000000000002');

-- مساعد بنطاق قراءة الطلاب على «مجموعة أ» فقط.
insert into app.teacher_memberships (id, teacher_id, user_id, role_in_workspace, status) values
  ('44444444-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000001',
   '11111111-0000-4000-8000-000000000003', 'assistant', 'active');

insert into app.assistant_permissions (membership_id, action, scope_group_ids) values
  ('44444444-0000-4000-8000-000000000001', 'students:read', array['22222222-0000-4000-8000-000000000001']::uuid[]);

-- ---------- انتحال الهوية ----------
create or replace function pg_temp.login_as(target uuid) returns void
language plpgsql as $$
begin
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', target::text, 'role', 'authenticated',
                       'iat', extract(epoch from now())::bigint)::text,
    true
  );
  set local role authenticated;
end;
$$;

create or replace function pg_temp.logout() returns void
language plpgsql as $$
begin
  reset role;
  perform set_config('request.jwt.claims', '', true);
end;
$$;
grant execute on function pg_temp.login_as(uuid) to authenticated;
grant execute on function pg_temp.logout() to authenticated;

-- =====================================================================
--  ١) H-01 — عضوية المالك مضمونة تلقائيًا
-- =====================================================================
select is(
  (select count(*)::int from app.teacher_memberships
   where teacher_id = '11111111-0000-4000-8000-000000000001'
     and user_id = '11111111-0000-4000-8000-000000000001'
     and role_in_workspace = 'teacher'
     and status = 'active'),
  1,
  'H-01: مُشغِّل 0016 ينشئ عضوية المالك عند إنشاء المدرس'
);

select pg_temp.login_as('11111111-0000-4000-8000-000000000001');
select is(
  (select count(*)::int from public.locations),
  1,
  'H-01: المدرس المالك يرى مكانه الوحيد (لا صفر)'
);
select pg_temp.logout();

select pg_temp.login_as('11111111-0000-4000-8000-000000000002');
select is(
  (select count(*)::int from public.locations),
  1,
  'عزل: المدرس الثاني يرى مكانه فقط، لا مكان غيره'
);
select is(
  (select bool_and(name = 'شبين ٦') from public.locations),
  true,
  'عزل: لا يتسرّب اسم مكان المدرس الأول'
);
select pg_temp.logout();

-- =====================================================================
--  ٢) نطاق المساعد على ملفات الطلاب
-- =====================================================================
select pg_temp.login_as('11111111-0000-4000-8000-000000000003');
select is(
  (select count(*)::int from app.student_profiles),
  1,
  'نطاق: المساعد يرى طالب مجموعته فقط'
);
select is(
  (select bool_and(full_name = 'طالب في أ') from app.student_profiles),
  true,
  'نطاق: طالب المجموعة الأخرى لا يظهر للمساعد'
);
select is(
  (select count(*)::int from public.groups),
  1,
  'نطاق: المساعد يرى مجموعته المصرَّح بها فقط'
);
select pg_temp.logout();

-- =====================================================================
--  ٣) التحويل يحفظ التاريخ
-- =====================================================================
select pg_temp.login_as('11111111-0000-4000-8000-000000000001');

select is(
  (app.group_member_transfer(
     '11111111-0000-4000-8000-000000000001',
     '33333333-0000-4000-8000-000000000001',
     array['22222222-0000-4000-8000-000000000002']::uuid[],
     null
   ) ->> 'opened')::int,
  1,
  'تحويل: تُفتح عضوية واحدة في المجموعة الهدف'
);

select is(
  (select count(*)::int from public.group_memberships
   where student_profile_id = '33333333-0000-4000-8000-000000000001'),
  2,
  'تحويل: الصف التاريخي محفوظ (صفّان لا واحد)'
);

select is(
  (select count(*)::int from public.group_memberships
   where student_profile_id = '33333333-0000-4000-8000-000000000001'
     and left_at is null),
  1,
  'تحويل: عضوية سارية واحدة فقط في أي وقت'
);

-- =====================================================================
--  ٤) حراسات الصلاحيات على الخادم
-- =====================================================================
select throws_ok(
  $$ select app.group_member_remove(
       '11111111-0000-4000-8000-000000000003',
       '22222222-0000-4000-8000-000000000002',
       '33333333-0000-4000-8000-000000000002') $$,
  '42501',
  null,
  'حراسة: مساعد بلا groups:write لا يسحب عضويات'
);

select throws_ok(
  $$ insert into app.student_profiles (teacher_id, full_name, local_code, guardian_phone_e164)
     values ('11111111-0000-4000-8000-000000000001', 'طالب مباشر', 'ZZ000001', '+201000000009') $$,
  '42501',
  null,
  'M-05: الكتابة المباشرة على ملفات الطلاب ممنوعة من المتصفح'
);

-- =====================================================================
--  ٥) الأرشفة تُغلق العضوية ولا تحذف
-- =====================================================================
select lives_ok(
  $$ select app.entity_archive(
       '11111111-0000-4000-8000-000000000001', 'group',
       '22222222-0000-4000-8000-000000000002', 'إغلاق اختباري') $$,
  'أرشفة: المجموعة تُؤرشف بحالة لا بحذف'
);

select is(
  (select count(*)::int from public.group_memberships
   where group_id = '22222222-0000-4000-8000-000000000002'
     and left_at is null),
  0,
  'أرشفة: كل عضويات المجموعة المؤرشفة أُغلقت'
);

-- =====================================================================
--  ٦) التكرار تنبيه لا دمج
-- =====================================================================
select pg_temp.logout();

select ok(
  exists (
    select 1
    from jsonb_array_elements(
      app.student_duplicate_hints(
        '11111111-0000-4000-8000-000000000001',
        null, '+201000000001', 'اسم مختلف', null
      )
    ) as hint
    where hint ->> 'reasons' like '%same_guardian_phone%'
  ),
  'تكرار: الهاتف يعيد تنبيهًا (reasons) بدل الدمج'
);

select is(
  (select count(*)::int from app.student_profiles
   where teacher_id = '11111111-0000-4000-8000-000000000001'),
  2,
  'تكرار: عدد الطلاب لم يتغيّر — لا دمج تلقائي'
);

select * from finish();
rollback;
