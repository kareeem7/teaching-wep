-- =====================================================================
--  0018 — عروض قراءة لواجهة المدرس (المرحلة ٠٤)
--  ---------------------------------------------------------------------
--  مخطط `app` غير مكشوف في PostgREST، فصفحات المدرس تحتاج مدخلًا في `public`.
--  كل العروض `security_invoker = true`: أي أنها تعمل **بصلاحية القارئ**، فتمرّ
--  عبر سياسات RLS نفسها. العرض ليس بابًا خلفيًا، ولا يمنح صفًا واحدًا إضافيًا.
-- =====================================================================

begin;

-- ---------- ١) توسيع my_students بحقول الملف المطلوبة للواجهة ----------
-- `create or replace view` لا يضيف أعمدة في الوسط (42P16) ⇒ الإسقاط ثم الإنشاء.
-- لا كائن يعتمد على هذا العرض (التحقق: pg_depend ⇒ 0).
drop view if exists public.my_students;

create view public.my_students
with (security_invoker = true) as
select
  sp.id,
  sp.teacher_id,
  sp.full_name,
  sp.local_code,
  sp.grade,
  sp.grade_id,
  sp.phone_e164,
  sp.guardian_phone_e164,
  sp.notes,
  sp.status,
  sp.user_id,
  sp.linked_at,
  sp.created_at,
  sp.updated_at
from app.student_profiles sp
where app.is_workspace_teacher(sp.teacher_id)
   or app.assistant_can_see_student(sp.id, 'students:read');

comment on view public.my_students is
  'طلاب المساحة للمدرس/المساعد فقط (سياسة student_profiles_select_teacher).';

-- ---------- ٢) عضويات المجموعات مع التاريخ ----------
create or replace view public.my_group_memberships
with (security_invoker = true) as
select
  gm.id,
  gm.group_id,
  gm.student_profile_id,
  gm.joined_at,
  gm.left_at
from public.group_memberships gm;

comment on view public.my_group_memberships is
  'عضويات المجموعات كما هي محكومة بـgroup_memberships_select. left_at غير فارغ = تاريخ محفوظ.';

-- ---------- ٣) المساعدون وصلاحياتهم ----------
create or replace view public.my_assistants
with (security_invoker = true) as
select
  m.id as membership_id,
  m.teacher_id,
  m.user_id,
  p.full_name,
  right(coalesce(p.phone_e164, ''), 4) as phone_last4,
  m.role_in_workspace,
  m.status,
  m.created_at,
  coalesce(
    (
      select jsonb_object_agg(ap.action, to_jsonb(ap.scope_group_ids))
      from app.assistant_permissions ap
      where ap.membership_id = m.id
    ),
    '{}'::jsonb
  ) as permissions
from app.teacher_memberships m
join app.profiles p on p.user_id = m.user_id
where m.role_in_workspace = 'assistant'
  and (
    app.is_workspace_teacher(m.teacher_id)
    or m.user_id = auth.uid()
  );

comment on view public.my_assistants is
  'مساعدو المساحة للمدرس المالك، وصف المساعد نفسه له. لا يُعرض مساعدو مدرس آخر.';

-- ---------- ٤) تحقق ----------
do $$
declare
  v_missing integer;
begin
  select count(*) into v_missing
  from (values ('my_students'), ('my_group_memberships'), ('my_assistants')) as t(name)
  where not exists (
    select 1 from information_schema.views v
    where v.table_schema = 'public' and v.table_name = t.name
  );

  if v_missing > 0 then
    raise exception 'teacher-views-missing: %', v_missing;
  end if;
end;
$$;

commit;
