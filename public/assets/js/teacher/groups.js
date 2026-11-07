/**
 * المجموعات وتفاصيلها (المرحلة ٠٤).
 *
 * الحدود:
 *   • قراءة المجموعات/المواعيد/العضويات عبر RLS (جداول public) — المساعد يرى
 *     مجموعاته فقط حسب `scope_group_ids`.
 *   • كل تغيير عضوية أو تحويل يمرّ عبر `groups-transfer` (Edge Function) التي
 *     تنادي دوال 0017: إغلاق بتاريخ + فتح جديد + تدقيق، في معاملة واحدة.
 *   • التحويل **لا يمحو التاريخ**: الصف القديم يبقى بـ`left_at`.
 *   • لا حذف مجموعة: الأرشفة تُغلق عضوياتها السارية وتُبقي السجل.
 */
import { getSupabaseClient } from '../supabase-client.js';
import { selectAll, callFunction, ApiClientError, showFormError, setBusy } from '../api.js';
import { guardPage } from '../auth-guard.js';
import { escapeHtml, formatDateTime, qs, announce } from '../ui.js';

const WEEKDAYS = Object.freeze(['السبت', 'الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة']);

/** @param {unknown} value */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * تصفية المجموعات — دالة نقية قابلة للاختبار.
 * @param {Array<Record<string, unknown>>} rows
 * @param {{q?: string, status?: string}} filters
 */
export function filterGroups(rows, filters = {}) {
  const query = text(filters.q).trim().toLowerCase();
  const status = text(filters.status).trim();
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (status && text(row.status) !== status) return false;
    if (!query) return true;
    return [text(row.name), text(row.subject), text(row.grade)].join(' ').toLowerCase().includes(query);
  });
}

/**
 * يجمع عضويات كل مجموعة ويحسب الطلاب الفريدين (الطالب في مجموعتين لا يُحسب مرتين).
 * @param {Array<Record<string, unknown>>} memberships
 */
export function summarizeMembers(memberships) {
  const rows = Array.isArray(memberships) ? memberships.filter((row) => !row.left_at) : [];
  /** @type {Map<string, Set<string>>} */
  const byGroup = new Map();
  const uniqueStudents = new Set();
  for (const row of rows) {
    const groupId = text(row.group_id);
    const studentId = text(row.student_profile_id);
    if (!byGroup.has(groupId)) byGroup.set(groupId, new Set());
    byGroup.get(groupId).add(studentId);
    uniqueStudents.add(studentId);
  }
  return {
    perGroup: Object.fromEntries([...byGroup].map(([groupId, set]) => [groupId, set.size])),
    uniqueStudents: uniqueStudents.size,
    activeMemberships: rows.length,
  };
}

/**
 * حالة المواعيد لكل يوم — تُعرض بترتيب الأسبوع المحلي (السبت = 0).
 * @param {Array<Record<string, unknown>>} slots
 */
export function groupSlotsByDay(slots) {
  const rows = Array.isArray(slots) ? slots : [];
  return WEEKDAYS.map((label, index) => ({
    weekday: index,
    label,
    slots: rows
      .filter((row) => Number(row.weekday) === index)
      .sort((a, b) => text(a.starts_at).localeCompare(text(b.starts_at))),
  })).filter((entry) => entry.slots.length > 0);
}

/** @param {object|null} client */
async function sessionToken(client) {
  const { data } = await client.auth.getSession();
  return data?.session?.access_token ?? null;
}

/** صفحة قائمة المجموعات. */
export async function initGroupsPage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const errorHost = qs('[data-list-error]');
  const tbody = qs('[data-groups-body]');
  const emptyHost = qs('[data-groups-empty]');
  const summaryHost = qs('[data-groups-summary]');
  const searchInput = qs('[data-filter="q"]');
  const statusSelect = qs('[data-filter="status"]');
  const form = qs('[data-form="create-group"]');

  const profileRows = await selectAll(client, 'me');
  const teacherId = text(profileRows?.[0]?.user_id);

  let groups = [];
  let memberships = [];

  const render = () => {
    const filtered = filterGroups(groups, { q: searchInput?.value ?? '', status: statusSelect?.value ?? '' });
    const summary = summarizeMembers(memberships);
    if (tbody) {
      tbody.textContent = '';
      for (const group of filtered) {
        const tr = document.createElement('tr');
        const id = text(group.id);
        tr.innerHTML = `
          <td><a href="../../pages/teacher/group-detail.html?id=${encodeURIComponent(id)}">${escapeHtml(text(group.name) || '—')}</a></td>
          <td>${escapeHtml(text(group.subject) || '—')}</td>
          <td>${escapeHtml(text(group.grade) || '—')}</td>
          <td class="tnum">${summary.perGroup[id] ?? 0}</td>
          <td>${text(group.status) === 'archived' ? 'مؤرشفة' : 'نشطة'}</td>
        `;
        tbody.append(tr);
      }
    }
    if (emptyHost) emptyHost.hidden = filtered.length > 0;
    if (summaryHost) {
      summaryHost.textContent = `${filtered.length} مجموعة · ${summary.uniqueStudents} طالبًا فريدًا في المجموعات`;
    }
  };

  const load = async () => {
    if (errorHost) errorHost.hidden = true;
    try {
      groups = await selectAll(client, 'groups');
      memberships = await selectAll(client, 'my_group_memberships');
      render();
      return { allowed: true, groups: groups.length };
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تحميل المجموعات.';
        errorHost.hidden = false;
      }
      return { allowed: true, error: 'load-failed' };
    }
  };

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(/** @type {HTMLFormElement} */ (form));
    const errorHostForm = form.querySelector('[data-form-error]');
    const submit = form.querySelector('[type="submit"]');
    showFormError(errorHostForm, null);
    setBusy(submit, true);

    try {
      const { error } = await client.from('groups').insert({
        teacher_id: teacherId,
        name: String(data.get('name') ?? '').trim(),
        subject: String(data.get('subject') ?? '').trim() || null,
        grade: String(data.get('grade') ?? '').trim() || null,
      });
      if (error) throw new ApiClientError('INSERT_FAILED', error.message ?? 'تعذّر إنشاء المجموعة.');
      announce('تم إنشاء المجموعة.');
      form.reset();
      await load();
    } catch (error) {
      showFormError(errorHostForm, error instanceof ApiClientError ? error.message : 'تعذّر إنشاء المجموعة.');
    } finally {
      setBusy(submit, false);
    }
  });

  searchInput?.addEventListener('input', render);
  statusSelect?.addEventListener('change', render);

  return await load();
}

/** صفحة تفاصيل مجموعة: الأعضاء، المواعيد، والتحويل. */
export async function initGroupDetailPage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const groupId = new URLSearchParams(globalThis.location?.search ?? '').get('id') ?? '';
  document.body.dataset.groupId = groupId;

  const errorHost = qs('[data-group-error]');
  const titleHost = qs('[data-group-name]');
  const memberBody = qs('[data-members-body]');
  const slotsHost = qs('[data-slots]');
  const studentSelect = qs('[data-field="student_id"]');
  const targetSelect = qs('[data-field="to_group_id"]');

  if (!groupId) {
    if (errorHost) {
      errorHost.textContent = 'لا يوجد معرّف مجموعة في العنوان.';
      errorHost.hidden = false;
    }
    return { allowed: true, error: 'missing-id' };
  }

  let state = { group: null, students: [], memberships: [], slots: [], groups: [] };

  const load = async () => {
    if (errorHost) errorHost.hidden = true;
    try {
      const [groups, students, memberships, slots] = await Promise.all([
        selectAll(client, 'groups'),
        selectAll(client, 'my_students'),
        selectAll(client, 'my_group_memberships'),
        selectAll(client, 'schedule_slots'),
      ]);

      const group = groups.find((row) => text(row.id) === groupId);
      if (!group) {
        if (errorHost) {
          errorHost.textContent = 'هذه المجموعة ليست في نطاقك.';
          errorHost.hidden = false;
        }
        return { allowed: true, error: 'not-found' };
      }

      state = {
        group,
        students,
        memberships: memberships.filter((row) => text(row.group_id) === groupId),
        slots: slots.filter((row) => text(row.group_id) === groupId),
        groups: groups.filter((row) => text(row.id) !== groupId && text(row.status) !== 'archived'),
      };

      if (titleHost) titleHost.textContent = text(group.name);

      const activeMembers = state.memberships.filter((row) => !row.left_at);
      const studentById = new Map(state.students.map((row) => [text(row.id), row]));

      if (memberBody) {
        memberBody.textContent = '';
        for (const row of activeMembers) {
          const student = studentById.get(text(row.student_profile_id));
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td>${escapeHtml(text(student?.full_name) || 'طالب')}</td>
            <td class="tnum">${escapeHtml(text(student?.local_code) || '—')}</td>
            <td class="tnum">${escapeHtml(formatDateTime(row.joined_at))}</td>
            <td>
              <button class="btn-mh btn-mh--ghost" type="button" data-remove-student
                      data-id="${escapeHtml(text(row.student_profile_id))}">سحب</button>
            </td>
          `;
          memberBody.append(tr);
        }
      }

      // المتاحون للإضافة: طلاب المساحة غير الساريين في هذه المجموعة.
      const activeIds = new Set(state.memberships.filter((row) => !row.left_at).map((row) => text(row.student_profile_id)));
      if (studentSelect) {
        studentSelect.innerHTML = state.students
          .filter((row) => !activeIds.has(text(row.id)) && text(row.status) !== 'archived')
          .map((row) => `<option value="${escapeHtml(text(row.id))}">${escapeHtml(text(row.full_name))}</option>`)
          .join('');
      }
      if (targetSelect) {
        targetSelect.innerHTML = state.groups
          .map((row) => `<option value="${escapeHtml(text(row.id))}">${escapeHtml(text(row.name))}</option>`)
          .join('');
      }

      if (slotsHost) {
        slotsHost.textContent = '';
        for (const day of groupSlotsByDay(state.slots)) {
          const li = document.createElement('li');
          li.textContent = `${day.label}: ${day.slots
            .map((slot) => `${text(slot.starts_at).slice(0, 5)}–${text(slot.ends_at).slice(0, 5)}`)
            .join(' · ')}`;
          slotsHost.append(li);
        }
        if (state.slots.length === 0) {
          const li = document.createElement('li');
          li.textContent = 'لا مواعيد مسجّلة لهذه المجموعة.';
          slotsHost.append(li);
        }
      }

      return { allowed: true, members: activeMembers.length };
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تحميل المجموعة.';
        errorHost.hidden = false;
      }
      return { allowed: true, error: 'load-failed' };
    }
  };

  const callGroups = async (body, button) => {
    setBusy(button ?? null, true);
    try {
      const token = await sessionToken(client);
      const result = await callFunction('groups-transfer', { body, token, fetchImpl: deps.fetchImpl });
      await load();
      return result;
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تنفيذ الإجراء.';
        errorHost.hidden = false;
      }
      return null;
    } finally {
      setBusy(button ?? null, false);
    }
  };

  qs('[data-form="add-member"]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const studentId = String(new FormData(/** @type {HTMLFormElement} */ (event.currentTarget)).get('student_id') ?? '');
    if (!studentId) return;
    const result = await callGroups({ action: 'add', group_id: groupId, student_ids: [studentId] });
    if (result) announce(result.added > 0 ? 'تمت إضافة الطالب.' : 'الطالب عضو بالفعل.');
  });

  qs('[data-form="transfer-member"]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(/** @type {HTMLFormElement} */ (event.currentTarget));
    const studentId = String(data.get('student_id') ?? '');
    const toGroup = String(data.get('to_group_id') ?? '');
    if (!studentId || !toGroup) return;
    const result = await callGroups({
      action: 'transfer',
      student_id: studentId,
      to_group_ids: [toGroup],
      from_group_ids: [groupId],
    });
    if (result) announce(`تم التحويل. أُغلقت ${result.closed} عضوية وفُتحت ${result.opened}.`);
  });

  document.addEventListener('click', async (event) => {
    const button = /** @type {HTMLElement} */ (event.target)?.closest?.('[data-remove-student]');
    if (!button) return;
    const studentId = button.getAttribute('data-id');
    if (!studentId) return;
    if (!globalThis.confirm?.('سحب الطالب من المجموعة؟ يبقى السجل التاريخي.')) return;
    const result = await callGroups({ action: 'remove', group_id: groupId, student_id: studentId }, button);
    if (result) announce('تم سحب العضوية مع حفظ التاريخ.');
  });

  qs('[data-action="archive-group"]')?.addEventListener('click', async (event) => {
    if (!globalThis.confirm?.('أرشفة المجموعة؟ تُغلق عضوياتها السارية ويبقى السجل.')) return;
    const button = /** @type {HTMLButtonElement} */ (event.currentTarget);
    const result = await callGroups({ action: 'archive', group_id: groupId }, button);
    if (result) announce('تمت أرشفة المجموعة.');
  });

  qs('[data-form="add-slot"]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = /** @type {HTMLFormElement} */ (event.currentTarget);
    const data = new FormData(form);
    const errorHostForm = form.querySelector('[data-form-error]');
    showFormError(errorHostForm, null);
    try {
      const { error } = await client.from('schedule_slots').insert({
        group_id: groupId,
        weekday: Number(data.get('weekday') ?? 0),
        starts_at: String(data.get('starts_at') ?? ''),
        ends_at: String(data.get('ends_at') ?? ''),
      });
      if (error) throw new ApiClientError('INSERT_FAILED', error.message ?? 'تعذّر حفظ الموعد.');
      announce('تم حفظ الموعد.');
      form.reset();
      await load();
    } catch (error) {
      showFormError(errorHostForm, error instanceof ApiClientError ? error.message : 'تعذّر حفظ الموعد.');
    }
  });

  return await load();
}
