/**
 * طلاب المدرس — القائمة، التسجيل، وملف الطالب (المرحلة ٠٤).
 *
 * الحدود:
 *   • القراءة من `public.my_students` (عرض security_invoker) ⇒ نفس سياسات RLS.
 *     المساعد بنطاق محدود يرى طلاب مجموعاته فقط، والمدرس يرى مساحته.
 *   • الكتابة عبر `students-register` (Edge Function) التي تنادي دوال `svc_*`:
 *     التحقق والصلاحيات والتدقيق في SQL، لا هنا.
 *   • التصفية والترقيم عرض فقط: القائمة أصلًا محكومة من الخادم.
 *   • التكرار **تنبيه** لا دمج: لا يُدمج طالبان أبدًا بسبب تشابه هاتف.
 */
import { getSupabaseClient } from '../supabase-client.js';
import { selectAll, callFunction, ApiClientError, showFormError, setBusy } from '../api.js';
import { guardPage } from '../auth-guard.js';
import { escapeHtml, formatDateTime, qs, announce } from '../ui.js';

export const PAGE_SIZE = 10;

const STATUS_LABELS = Object.freeze({
  pending_link: 'بانتظار الربط',
  active: 'مرتبط',
  archived: 'مؤرشف',
});

const DUPLICATE_LABELS = Object.freeze({
  same_phone: 'نفس رقم الطالب',
  same_guardian_phone: 'نفس رقم ولي الأمر',
  similar_name: 'اسم متشابه',
});

/** @param {unknown} value */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * تصفية طلاب المساحة — دالة نقية قابلة للاختبار.
 * @param {Array<Record<string, unknown>>} rows
 * @param {{q?: string, status?: string, grade?: string}} filters
 */
export function filterStudents(rows, filters = {}) {
  const query = text(filters.q).trim().toLowerCase();
  const status = text(filters.status).trim();
  const grade = text(filters.grade).trim();

  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (status && text(row.status) !== status) return false;
    if (grade && text(row.grade) !== grade) return false;
    if (!query) return true;
    const haystack = [text(row.full_name), text(row.local_code), text(row.phone_e164), text(row.guardian_phone_e164)]
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });
}

/**
 * تقطيع الصفحات — يعيد الصفحة الحالية مع حدودها.
 * @param {Array<unknown>} rows
 * @param {number} page يبدأ من ١
 * @param {number} [size]
 */
export function paginate(rows, page = 1, size = PAGE_SIZE) {
  const all = Array.isArray(rows) ? rows : [];
  const perPage = Math.max(1, Number(size) || PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(all.length / perPage));
  const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const start = (current - 1) * perPage;
  return {
    page: current,
    totalPages,
    totalRows: all.length,
    rows: all.slice(start, start + perPage),
  };
}

/**
 * ملخص تنبيهات التكرار كما يعيدها الخادم (لا دمج).
 * @param {unknown} duplicates
 */
export function describeDuplicates(duplicates) {
  if (!Array.isArray(duplicates) || duplicates.length === 0) return '';
  return duplicates
    .slice(0, 5)
    .map((item) => {
      const reasons = Array.isArray(item?.reasons)
        ? item.reasons.map((reason) => DUPLICATE_LABELS[reason] ?? reason).join(' · ')
        : '';
      return `${text(item?.full_name) || 'طالب'}${item?.local_code ? ` (${text(item.local_code)})` : ''} — ${reasons}`;
    })
    .join(' | ');
}

/** @param {object|null} client */
async function sessionToken(client) {
  const { data } = await client.auth.getSession();
  return data?.session?.access_token ?? null;
}

/** @param {object|null} client */
async function profileOf(client) {
  const rows = await selectAll(client, 'me');
  return Array.isArray(rows) ? rows[0] ?? null : null;
}

/**
 * @param {Record<string, unknown>} student
 * @param {string} base
 */
function buildStudentRow(student, base) {
  const tr = document.createElement('tr');
  const id = text(student.id);
  tr.innerHTML = `
    <td><a href="${base}pages/teacher/student-profile.html?id=${encodeURIComponent(id)}">${escapeHtml(text(student.full_name) || '—')}</a></td>
    <td class="tnum">${escapeHtml(text(student.local_code) || '—')}</td>
    <td class="tnum">${escapeHtml(text(student.phone_e164) || '—')}</td>
    <td>${escapeHtml(text(student.grade) || '—')}</td>
    <td>${escapeHtml(STATUS_LABELS[text(student.status)] ?? text(student.status))}</td>
    <td class="tnum">${escapeHtml(formatDateTime(student.created_at))}</td>
  `;
  return tr;
}

/** صفحة قائمة الطلاب. */
export async function initStudentsPage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const errorHost = qs('[data-list-error]');
  const tbody = qs('[data-students-body]');
  const countHost = qs('[data-students-count]');
  const pageHost = qs('[data-pagination]');
  const emptyHost = qs('[data-students-empty]');
  const searchInput = qs('[data-filter="q"]');
  const statusSelect = qs('[data-filter="status"]');
  const gradeSelect = qs('[data-filter="grade"]');

  let students = [];
  let page = 1;

  const renderTable = () => {
    const filtered = filterStudents(students, {
      q: searchInput?.value ?? '',
      status: statusSelect?.value ?? '',
      grade: gradeSelect?.value ?? '',
    });
    const slice = paginate(filtered, page);
    page = slice.page;

    if (tbody) {
      tbody.textContent = '';
      for (const student of slice.rows) tbody.append(buildStudentRow(student, '../../'));
    }
    if (emptyHost) emptyHost.hidden = slice.rows.length > 0;
    if (countHost) countHost.textContent = `${slice.totalRows} طالب`;
    if (pageHost) {
      pageHost.textContent = `صفحة ${slice.page} من ${slice.totalPages}`;
      pageHost.dataset.page = String(slice.page);
      pageHost.dataset.totalPages = String(slice.totalPages);
    }
  };

  const load = async () => {
    if (errorHost) errorHost.hidden = true;
    try {
      students = await selectAll(client, 'my_students');
      const grades = [...new Set(students.map((row) => text(row.grade)).filter(Boolean))].sort();
      if (gradeSelect) {
        gradeSelect.innerHTML = `<option value="">كل الصفوف</option>${grades
          .map((grade) => `<option value="${escapeHtml(grade)}">${escapeHtml(grade)}</option>`)
          .join('')}`;
      }
      renderTable();
      return { allowed: true, count: students.length };
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تحميل الطلاب.';
        errorHost.hidden = false;
      }
      return { allowed: true, error: 'load-failed' };
    }
  };

  searchInput?.addEventListener('input', () => {
    page = 1;
    renderTable();
  });
  statusSelect?.addEventListener('change', () => {
    page = 1;
    renderTable();
  });
  gradeSelect?.addEventListener('change', () => {
    page = 1;
    renderTable();
  });
  qs('[data-action="next-page"]')?.addEventListener('click', () => {
    page += 1;
    renderTable();
  });
  qs('[data-action="prev-page"]')?.addEventListener('click', () => {
    page -= 1;
    renderTable();
  });

  return await load();
}

/** صفحة تسجيل طالب جديد. */
export async function initStudentCreatePage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const form = qs('[data-form="create-student"]');
  if (!form) return { allowed: true, error: 'no-form' };

  const profile = await profileOf(client);
  const gradeSelect = qs('[data-field="grade_id"]');
  if (gradeSelect && profile) {
    try {
      const grades = await selectAll(client, 'grades');
      gradeSelect.innerHTML = `<option value="">بدون صف</option>${grades
        .filter((row) => text(row.status) !== 'archived')
        .map((row) => `<option value="${escapeHtml(text(row.id))}">${escapeHtml(text(row.name))}</option>`)
        .join('')}`;
    } catch {
      /* الصفوف اختيارية: فشل تحميلها لا يمنع التسجيل */
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(/** @type {HTMLFormElement} */ (form));
    const errorHost = form.querySelector('[data-form-error]');
    const resultHost = qs('[data-create-result]');
    const submit = form.querySelector('[type="submit"]');
    showFormError(errorHost, null);
    setBusy(submit, true);

    try {
      const token = await sessionToken(client);
      const result = await callFunction('students-register', {
        body: {
          action: 'register',
          full_name: String(data.get('full_name') ?? '').trim(),
          local_code: String(data.get('local_code') ?? '').trim(),
          phone: String(data.get('phone') ?? '').trim() || null,
          guardian_phone: String(data.get('guardian_phone') ?? '').trim() || null,
          grade_id: String(data.get('grade_id') ?? '').trim() || null,
          notes: String(data.get('notes') ?? '').trim() || null,
        },
        token,
        fetchImpl: deps.fetchImpl,
      });

      const duplicateText = describeDuplicates(result.duplicates);
      if (resultHost) {
        resultHost.hidden = false;
        resultHost.textContent = duplicateText
          ? `تم التسجيل. تنبيه تكرار محتمل (لم يُدمج شيء): ${duplicateText}`
          : 'تم تسجيل الطالب.';
      }
      announce('تم تسجيل الطالب.');
      form.reset();
      return result;
    } catch (error) {
      showFormError(errorHost, error instanceof ApiClientError ? error.message : 'تعذّر تسجيل الطالب.');
      return null;
    } finally {
      setBusy(submit, false);
    }
  });

  return { allowed: true };
}

/** صفحة ملف الطالب: تعديل، أرشفة، ودعوة ربط. */
export async function initStudentProfilePage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const studentId = new URLSearchParams(globalThis.location?.search ?? '').get('id') ?? '';
  document.body.dataset.studentId = studentId;

  const errorHost = qs('[data-profile-error]');
  const titleHost = qs('[data-student-name]');
  const metaHost = qs('[data-student-meta]');
  const groupHost = qs('[data-student-groups]');
  const historyHost = qs('[data-membership-history]');
  const linkHost = qs('[data-link-result]');

  if (!studentId) {
    if (errorHost) {
      errorHost.textContent = 'لا يوجد معرّف طالب في العنوان. افتح الملف من قائمة الطلاب.';
      errorHost.hidden = false;
    }
    return { allowed: true, error: 'missing-id' };
  }

  const load = async () => {
    if (errorHost) errorHost.hidden = true;
    try {
      const students = await selectAll(client, 'my_students');
      const student = students.find((row) => text(row.id) === studentId);
      if (!student) {
        if (errorHost) {
          errorHost.textContent = 'هذا الطالب ليس في مساحتك.';
          errorHost.hidden = false;
        }
        return { allowed: true, error: 'not-found' };
      }

      if (titleHost) titleHost.textContent = text(student.full_name);
      if (metaHost) {
        metaHost.textContent = [
          `الكود: ${text(student.local_code) || '—'}`,
          `الحالة: ${STATUS_LABELS[text(student.status)] ?? text(student.status)}`,
          `الصف: ${text(student.grade) || '—'}`,
          `الهاتف: ${text(student.phone_e164) || '—'}`,
          `ولي الأمر: ${text(student.guardian_phone_e164) || '—'}`,
        ].join(' · ');
      }

      const form = qs('[data-form="edit-student"]');
      if (form) {
        for (const field of ['full_name', 'phone_e164', 'guardian_phone_e164']) {
          const input = form.querySelector(`[name="${field}"]`);
          if (input && !input.value) input.value = text(student[field]);
        }
        const notes = form.querySelector('[name="notes"]');
        if (notes && !notes.value) notes.value = text(student.notes);
      }

      const memberships = await selectAll(client, 'my_group_memberships');
      const mine = memberships.filter((row) => text(row.student_profile_id) === studentId);
      const active = mine.filter((row) => !row.left_at);
      const groups = await selectAll(client, 'groups');
      const groupName = new Map(groups.map((row) => [text(row.id), text(row.name)]));

      if (groupHost) {
        groupHost.textContent = '';
        for (const row of active) {
          const li = document.createElement('li');
          li.textContent = `${groupName.get(text(row.group_id)) ?? 'مجموعة'} — منذ ${formatDateTime(row.joined_at)}`;
          groupHost.append(li);
        }
        if (active.length === 0) {
          const li = document.createElement('li');
          li.textContent = 'لا عضوية سارية في أي مجموعة.';
          groupHost.append(li);
        }
      }

      if (historyHost) {
        // التاريخ يُعرض كاملًا: التحويل لا يمحو الماضي.
        historyHost.textContent = '';
        for (const row of mine.slice().sort((a, b) => String(a.joined_at).localeCompare(String(b.joined_at)))) {
          const li = document.createElement('li');
          li.textContent = `${groupName.get(text(row.group_id)) ?? 'مجموعة'} — ${formatDateTime(row.joined_at)} → ${
            row.left_at ? formatDateTime(row.left_at) : 'سارية'
          }`;
          historyHost.append(li);
        }
      }

      return { allowed: true, student };
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تحميل ملف الطالب.';
        errorHost.hidden = false;
      }
      return { allowed: true, error: 'load-failed' };
    }
  };

  qs('[data-form="edit-student"]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = /** @type {HTMLFormElement} */ (event.currentTarget);
    const data = new FormData(form);
    const errorHostForm = form.querySelector('[data-form-error]');
    const submit = form.querySelector('[type="submit"]');
    showFormError(errorHostForm, null);
    setBusy(submit, true);

    /** @type {Record<string, string>} */
    const patch = {};
    for (const field of ['full_name', 'phone_e164', 'guardian_phone_e164', 'notes']) {
      const value = String(data.get(field) ?? '').trim();
      if (value.length > 0) patch[field] = value;
    }

    if (Object.keys(patch).length === 0) {
      showFormError(errorHostForm, 'لا تغييرات لحفظها.');
      setBusy(submit, false);
      return;
    }

    try {
      const token = await sessionToken(client);
      const result = await callFunction('students-register', {
        body: { action: 'update', student_profile_id: studentId, patch },
        token,
        fetchImpl: deps.fetchImpl,
      });
      const duplicateText = describeDuplicates(result.duplicates);
      announce(duplicateText ? `تم الحفظ. تنبيه تكرار: ${duplicateText}` : 'تم حفظ التعديل.');
      form.reset();
      await load();
    } catch (error) {
      showFormError(errorHostForm, error instanceof ApiClientError ? error.message : 'تعذّر حفظ التعديل.');
    } finally {
      setBusy(submit, false);
    }
  });

  qs('[data-action="archive-student"]')?.addEventListener('click', async (event) => {
    const button = /** @type {HTMLButtonElement} */ (event.currentTarget);
    const reason = globalThis.prompt?.('سبب الأرشفة (اختياري):') ?? null;
    if (reason === null) return;
    setBusy(button, true);
    try {
      const token = await sessionToken(client);
      await callFunction('students-register', {
        body: { action: 'archive', student_profile_id: studentId, reason },
        token,
        fetchImpl: deps.fetchImpl,
      });
      announce('تمت أرشفة الطالب. السجل التاريخي محفوظ.');
      await load();
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر أرشفة الطالب.';
        errorHost.hidden = false;
      }
    } finally {
      setBusy(button, false);
    }
  });

  qs('[data-action="link-invitation"]')?.addEventListener('click', async (event) => {
    const button = /** @type {HTMLButtonElement} */ (event.currentTarget);
    setBusy(button, true);
    try {
      const token = await sessionToken(client);
      const result = await callFunction('students-register', {
        body: { action: 'link-invitation', student_profile_id: studentId, ttl_hours: 72 },
        token,
        fetchImpl: deps.fetchImpl,
      });
      if (linkHost) {
        linkHost.hidden = false;
        linkHost.textContent = `رابط الربط (يُعرض مرة واحدة، ينتهي ${formatDateTime(result.expires_at)}): ${text(result.link)}`;
      }
      announce('تم إنشاء رابط الربط. انسخه الآن — لن يُعرض مرة أخرى.');
    } catch (error) {
      if (linkHost) {
        linkHost.hidden = false;
        linkHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر إنشاء رابط الربط.';
      }
    } finally {
      setBusy(button, false);
    }
  });

  return await load();
}
