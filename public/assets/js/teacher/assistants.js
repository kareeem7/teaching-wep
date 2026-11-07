/**
 * المساعدون وصلاحياتهم (المرحلة ٠٤).
 *
 * الحدود:
 *   • القراءة من `public.my_assistants` (RLS): المدرس يرى مساعديه، والمساعد يرى صفه فقط.
 *   • كل كتابة عبر `assistants-permissions` (Edge Function) ⇒ دوال 0014:
 *     المدرس المالك فقط، والنطاق يُفحص لكل مجموعة قبل أي كتابة.
 *   • «مراجعة قبل الحفظ» إلزامية: `preview` يعيد الفرق بلا كتابة، ثم `set` يحفظ.
 *   • الصلاحية فِعل + مجموعات؛ والمجموعات المستقلة لكل فعل.
 *   • السحب/الإيقاف يسري فورًا على الطلبات التالية لأن RLS تقرأ الحالة لحظيًا.
 */
import { getSupabaseClient } from '../supabase-client.js';
import { selectAll, callFunction, ApiClientError, showFormError, setBusy } from '../api.js';
import { guardPage } from '../auth-guard.js';
import { escapeHtml, formatDateTime, qs, announce } from '../ui.js';

/** الأفعال المعروضة — مطابقة لقيد `app.assistant_permissions.action`. */
export const ACTIONS = Object.freeze([
  { key: 'students:read', label: 'قراءة الطلاب' },
  { key: 'students:write', label: 'تعديل الطلاب' },
  { key: 'groups:read', label: 'قراءة المجموعات' },
  { key: 'groups:write', label: 'إدارة المجموعات' },
  { key: 'attendance:write', label: 'تسجيل الحضور' },
  { key: 'grades:read', label: 'قراءة الدرجات' },
  { key: 'grades:write', label: 'كتابة الدرجات' },
  { key: 'lessons:read', label: 'قراءة الدروس' },
  { key: 'exams:read', label: 'قراءة الامتحانات' },
  { key: 'exams:write', label: 'إدارة الامتحانات' },
]);

const STATUS_LABELS = Object.freeze({
  active: 'نشط',
  suspended: 'موقوف',
  revoked: 'مسحوب',
  invited: 'بانتظار التفعيل',
});

/** @param {unknown} value */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * يبني شكل الصلاحيات من عناصر الواجهة: { action: [groupIds] }.
 * @param {Record<string, string[]>} selected
 */
export function normalizePermissions(selected) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [action, groups] of Object.entries(selected ?? {})) {
    if (!ACTIONS.some((item) => item.key === action)) continue;
    const list = Array.isArray(groups) ? [...new Set(groups.filter(Boolean))] : [];
    if (list.length === 0) continue; // فعل بلا نطاق لا يُمنح بالخطأ
    out[action] = list;
  }
  return out;
}

/**
 * فرق مقروء من رد المعاينة (السيرفر يحسبه؛ هنا عرض فقط).
 * @param {{added?: string[], removed?: string[], changed?: string[]}} diff
 */
export function describeDiff(diff = {}) {
  const label = (key) => ACTIONS.find((item) => item.key === key)?.label ?? key;
  const added = Array.isArray(diff.added) ? diff.added.map(label) : [];
  const removed = Array.isArray(diff.removed) ? diff.removed.map(label) : [];
  const changed = Array.isArray(diff.changed) ? diff.changed.map(label) : [];
  const parts = [];
  if (added.length > 0) parts.push(`يُضاف: ${added.join(' · ')}`);
  if (removed.length > 0) parts.push(`يُسحب: ${removed.join(' · ')}`);
  if (changed.length > 0) parts.push(`تتغير مجموعاته: ${changed.join(' · ')}`);
  return parts.length > 0 ? parts.join(' | ') : 'لا تغيير في الصلاحيات.';
}

/** @param {object|null} client */
async function sessionToken(client) {
  const { data } = await client.auth.getSession();
  return data?.session?.access_token ?? null;
}

/** صفحة قائمة المساعدين + الدعوة. */
export async function initAssistantsPage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const errorHost = qs('[data-list-error]');
  const tbody = qs('[data-assistants-body]');
  const emptyHost = qs('[data-assistants-empty]');
  const form = qs('[data-form="invite-assistant"]');
  const resultHost = qs('[data-invite-result]');

  let assistants = [];

  const render = () => {
    if (!tbody) return;
    tbody.textContent = '';
    for (const row of assistants) {
      const permissions = row.permissions && typeof row.permissions === 'object' ? row.permissions : {};
      const actions = Object.keys(permissions)
        .map((key) => ACTIONS.find((item) => item.key === key)?.label ?? key)
        .join(' · ');
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${escapeHtml(text(row.full_name) || '—')}</td>
        <td class="tnum">${escapeHtml(text(row.phone_last4) || '—')}</td>
        <td>${escapeHtml(STATUS_LABELS[text(row.status)] ?? text(row.status))}</td>
        <td>${escapeHtml(actions || 'لا صلاحيات')}</td>
        <td class="tnum">${escapeHtml(formatDateTime(row.created_at))}</td>
        <td>
          <a class="btn-mh btn-mh--ghost" href="../../pages/teacher/assistant-permissions.html?id=${encodeURIComponent(
            text(row.membership_id),
          )}">الصلاحيات</a>
        </td>
      `;
      tbody.append(tr);
    }
    if (emptyHost) emptyHost.hidden = assistants.length > 0;
  };

  const load = async () => {
    if (errorHost) errorHost.hidden = true;
    try {
      assistants = await selectAll(client, 'my_assistants');
      render();
      return { allowed: true, count: assistants.length };
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تحميل المساعدين.';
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
      const token = await sessionToken(client);
      const result = await callFunction('assistants-permissions', {
        body: { action: 'invite', phone: String(data.get('phone') ?? '').trim(), ttl_hours: 72, permissions: {} },
        token,
        fetchImpl: deps.fetchImpl,
      });
      if (resultHost) {
        resultHost.hidden = false;
        resultHost.textContent = `رابط الدعوة (يُعرض مرة واحدة، ينتهي ${formatDateTime(result.expires_at)}): ${text(
          result.invite_link,
        )}`;
      }
      announce('تم إنشاء دعوة المساعد. انسخ الرابط الآن.');
 	  form.reset();
      await load();
    } catch (error) {
      showFormError(errorHostForm, error instanceof ApiClientError ? error.message : 'تعذّر إنشاء الدعوة.');
    } finally {
      setBusy(submit, false);
    }
  });

  return await load();
}

/** صفحة صلاحيات مساعد واحد: اختيار، معاينة، حفظ، وتغيير الحالة. */
export async function initAssistantPermissionsPage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const membershipId = new URLSearchParams(globalThis.location?.search ?? '').get('id') ?? '';
  document.body.dataset.membershipId = membershipId;

  const errorHost = qs('[data-permissions-error]');
  const titleHost = qs('[data-assistant-name]');
  const matrixHost = qs('[data-permissions-matrix]');
  const previewHost = qs('[data-preview-result]');

  if (!membershipId) {
    if (errorHost) {
      errorHost.textContent = 'لا يوجد معرّف عضوية في العنوان.';
      errorHost.hidden = false;
    }
    return { allowed: true, error: 'missing-id' };
  }

  const [assistants, groups] = await Promise.all([
    selectAll(client, 'my_assistants'),
    selectAll(client, 'groups'),
  ]);
  const assistant = assistants.find((row) => text(row.membership_id) === membershipId);

  if (!assistant) {
    if (errorHost) {
      errorHost.textContent = 'هذا المساعد ليس في مساحتك.';
      errorHost.hidden = false;
    }
    return { allowed: true, error: 'not-found' };
  }

  if (titleHost) titleHost.textContent = text(assistant.full_name) || 'مساعد';
  const activeGroups = groups.filter((row) => text(row.status) !== 'archived');

  const current = assistant.permissions && typeof assistant.permissions === 'object' ? assistant.permissions : {};

  const buildMatrix = () => {
    if (!matrixHost) return;
    matrixHost.textContent = '';
    for (const action of ACTIONS) {
      const selected = new Set(Array.isArray(current[action.key]) ? current[action.key].map(text) : []);
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'card-mh';
      fieldset.innerHTML = `
        <legend>${escapeHtml(action.label)}</legend>
        <label class="field">
          <input type="checkbox" data-action-key="${escapeHtml(action.key)}" ${selected.size > 0 ? 'checked' : ''}>
          <span>منح هذا الفعل</span>
        </label>
        <div class="row g-2" data-actions-groups="${escapeHtml(action.key)}">
          ${activeGroups
            .map(
              (group) => `
            <label class="col-md-4">
              <input type="checkbox" data-group-for="${escapeHtml(action.key)}"
                     value="${escapeHtml(text(group.id))}" ${selected.has(text(group.id)) ? 'checked' : ''}>
              <span>${escapeHtml(text(group.name))}</span>
            </label>`,
            )
            .join('')}
        </div>
      `;
      matrixHost.append(fieldset);
    }
  };

  const collect = () => {
    /** @type {Record<string, string[]>} */
    const selected = {};
    for (const action of ACTIONS) {
      const toggle = /** @type {HTMLInputElement|null} */ (qs(`[data-action-key="${action.key}"]`));
      if (!toggle?.checked) continue;
      const boxes = /** @type {NodeListOf<HTMLInputElement>} */ (
        document.querySelectorAll(`[data-group-for="${action.key}"]:checked`)
      );
      selected[action.key] = [...boxes].map((box) => box.value);
    }
    return normalizePermissions(selected);
  };

  const callAssistants = async (body, button) => {
    setBusy(button ?? null, true);
    try {
      const token = await sessionToken(client);
      return await callFunction('assistants-permissions', { body, token, fetchImpl: deps.fetchImpl });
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

  qs('[data-action="preview"]')?.addEventListener('click', async (event) => {
    const result = await callAssistants(
      { action: 'preview', membership_id: membershipId, permissions: collect() },
      /** @type {HTMLButtonElement} */ (event.currentTarget),
    );
    if (result && previewHost) {
      previewHost.hidden = false;
      previewHost.textContent = `مراجعة قبل الحفظ — ${describeDiff(result)}`;
    }
  });

  qs('[data-action="save"]')?.addEventListener('click', async (event) => {
    const result = await callAssistants(
      { action: 'set', membership_id: membershipId, permissions: collect() },
      /** @type {HTMLButtonElement} */ (event.currentTarget),
    );
    if (result) {
      announce(`تم حفظ الصلاحيات (${result.actions_count ?? 0} فعل).`);
      if (previewHost) {
        previewHost.hidden = false;
        previewHost.textContent = 'تم الحفظ. الصلاحيات تسري على الطلبات التالية فورًا.';
      }
    }
  });

  qs('[data-form="assistant-status"]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = /** @type {HTMLFormElement} */ (event.currentTarget);
    const data = new FormData(form);
    const errorHostForm = form.querySelector('[data-form-error]');
    showFormError(errorHostForm, null);

    const status = String(data.get('status') ?? '');
    const reason = String(data.get('reason') ?? '').trim();
    if (status === 'revoked' && reason.length < 5) {
      showFormError(errorHostForm, 'سحب الصلاحية يحتاج سببًا من ٥ أحرف على الأقل.');
      return;
    }

    const result = await callAssistants(
      { action: 'set-status', membership_id: membershipId, status, reason },
      form.querySelector('[type="submit"]'),
    );
    if (result) {
      announce(result.changed ? `تم تغيير الحالة إلى ${STATUS_LABELS[result.status] ?? result.status}.` : 'الحالة نفسها.');
      form.reset();
    }
  });

  buildMatrix();
  return { allowed: true };
}
