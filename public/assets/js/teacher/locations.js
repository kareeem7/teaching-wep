/**
 * الأماكن والمواد والصفوف — كيانات مستقلة داخل مساحة المدرس (المرحلة ٠٤).
 *
 * الحدود:
 *   • القراءة/الكتابة مباشرة عبر PostgREST على جداول `public` — وRLS هي الحكم:
 *     select لكل عضو مساحة نشط، وinsert/update للمدرس أو مساعد بنطاق كامل.
 *   • لا حذف: «الأرشفة» تغيير حالة (status = archived) فتبقى الروابط والتاريخ.
 *   • تشابه الاسم بين مدرسين لا يدمج شيئًا: التفرّد داخل المساحة فقط.
 *   • لا منطق صلاحية في المتصفح: أي محاولة غير مسموحة ترد من الخادم.
 */
import { getSupabaseClient } from '../supabase-client.js';
import { selectAll, ApiClientError, showFormError, setBusy } from '../api.js';
import { guardPage } from '../auth-guard.js';
import { escapeHtml, qs, announce } from '../ui.js';

export const ENTITIES = Object.freeze({
  locations: { table: 'locations', label: 'مكان', nameField: 'name' },
  subjects: { table: 'subjects', label: 'مادة', nameField: 'name' },
  grades: { table: 'grades', label: 'صف', nameField: 'name' },
});

/** @param {unknown} value */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * تصفية كيانات المساحة بالاسم — دالة نقية قابلة للاختبار.
 * @param {Array<Record<string, unknown>>} rows
 * @param {{q?: string, status?: string}} filters
 */
export function filterEntities(rows, filters = {}) {
  const query = text(filters.q).trim().toLowerCase();
  const status = text(filters.status).trim();
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (status && text(row.status) !== status) return false;
    if (!query) return true;
    return [text(row.name), text(row.address), text(row.notes)].join(' ').toLowerCase().includes(query);
  });
}

/**
 * تفصل النشط عن المؤرشف — الأرشيف يبقى ظاهرًا عند الطلب فقط.
 * @param {Array<Record<string, unknown>>} rows
 */
export function splitByStatus(rows) {
  const all = Array.isArray(rows) ? rows : [];
  return {
    active: all.filter((row) => text(row.status) !== 'archived'),
    archived: all.filter((row) => text(row.status) === 'archived'),
  };
}

/** @param {object|null} client */
async function teacherIdOf(client) {
  const rows = await selectAll(client, 'me');
  return text(rows?.[0]?.user_id);
}

/**
 * @param {object} client
 * @param {string} table
 * @param {Record<string, unknown>} payload
 */
async function insertEntity(client, table, payload) {
  const { data, error } = await client.from(table).insert(payload).select('*');
  if (error) throw new ApiClientError('INSERT_FAILED', error.message ?? 'تعذّر الحفظ.', { status: Number(error.code ?? 0) });
  return Array.isArray(data) ? data[0] : data;
}

/**
 * @param {object} client
 * @param {string} table
 * @param {string} id
 */
async function archiveEntity(client, table, id) {
  const { data, error } = await client.from(table).update({ status: 'archived' }).eq('id', id).select('*');
  if (error) throw new ApiClientError('ARCHIVE_FAILED', error.message ?? 'تعذّرت الأرشفة.', { status: Number(error.code ?? 0) });
  return Array.isArray(data) ? data[0] : data;
}

/**
 * @param {object} client
 * @param {string} table
 * @param {string} id
 * @param {Record<string, unknown>} patch
 */
async function updateEntity(client, table, id, patch) {
  const { data, error } = await client.from(table).update(patch).eq('id', id).select('*');
  if (error) throw new ApiClientError('UPDATE_FAILED', error.message ?? 'تعذّر التعديل.', { status: Number(error.code ?? 0) });
  return Array.isArray(data) ? data[0] : data;
}

/**
 * ترميز صف في جدول الكيانات.
 * @param {Record<string, unknown>} row
 * @param {string} kind
 */
function buildRow(row, kind) {
  const tr = document.createElement('tr');
  tr.dataset.entityId = text(row.id);
  tr.innerHTML = `
    <td>${escapeHtml(text(row.name) || '—')}</td>
    <td>${escapeHtml(text(row.address) ?? '')}</td>
    <td>${text(row.status) === 'archived' ? 'مؤرشف' : 'نشط'}</td>
    <td>
      <button class="btn-mh btn-mh--ghost" type="button" data-archive="${escapeHtml(kind)}"
              data-id="${escapeHtml(text(row.id))}">أرشفة</button>
    </td>
  `;
  return tr;
}

/** صفحة الأماكن/المواد/الصفوف. */
export async function initLocationsPage(deps = {}) {
  const client = deps.client ?? getSupabaseClient();
  const guard = deps.guard ? await deps.guard() : await guardPage();
  if (!guard.allowed) return { allowed: false, reason: guard.reason };

  const errorHost = qs('[data-list-error]');
  const searchInput = qs('[data-filter="q"]');
  const showArchived = qs('[data-filter="archived"]');
  const teacherId = await teacherIdOf(client);
  document.body.dataset.teacherId = teacherId;

  /** @type {Record<string, Array<Record<string, unknown>>>} */
  const cache = { locations: [], subjects: [], grades: [] };

  const render = (kind) => {
    const tbody = qs(`[data-${kind}-body]`);
    if (!tbody) return;
    const filtered = filterEntities(cache[kind], { q: searchInput?.value ?? '' });
    const split = splitByStatus(filtered);
    const rows = showArchived?.checked ? [...split.active, ...split.archived] : split.active;
    tbody.textContent = '';
    for (const row of rows) tbody.append(buildRow(row, kind));
    const empty = qs(`[data-${kind}-empty]`);
    if (empty) empty.hidden = rows.length > 0;
  };

  const load = async () => {
    if (errorHost) errorHost.hidden = true;
    try {
      for (const [kind, spec] of Object.entries(ENTITIES)) {
        cache[kind] = await selectAll(client, spec.table);
        render(kind);
      }
      return { allowed: true, counts: Object.fromEntries(Object.entries(cache).map(([k, v]) => [k, v.length])) };
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّر تحميل البيانات.';
        errorHost.hidden = false;
      }
      return { allowed: true, error: 'load-failed' };
    }
  };

  for (const [kind, spec] of Object.entries(ENTITIES)) {
    const form = qs(`[data-form="create-${kind}"]`);
    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const data = new FormData(/** @type {HTMLFormElement} */ (form));
      const errorHostForm = form.querySelector('[data-form-error]');
      const submit = form.querySelector('[type="submit"]');
      showFormError(errorHostForm, null);
      setBusy(submit, true);
      try {
        await insertEntity(client, spec.table, {
          teacher_id: teacherId,
          name: String(data.get('name') ?? '').trim(),
          ...(spec.table === 'locations'
            ? { address: String(data.get('address') ?? '').trim() || null }
            : {}),
        });
        announce(`تمت إضافة ${spec.label}.`);
        form.reset();
        await load();
      } catch (error) {
        showFormError(errorHostForm, error instanceof ApiClientError ? error.message : `تعذّرت إضافة ${spec.label}.`);
      } finally {
        setBusy(submit, false);
      }
    });
  }

  document.addEventListener('click', async (event) => {
    const button = /** @type {HTMLElement} */ (event.target)?.closest?.('[data-archive]');
    if (!button) return;
    const kind = button.getAttribute('data-archive');
    const id = button.getAttribute('data-id');
    const spec = ENTITIES[kind];
    if (!spec || !id) return;

    const name = text(cache[kind]?.find((row) => text(row.id) === id)?.name);
    if (!globalThis.confirm?.(`أرشفة «${name}»؟ تبقى البيانات والتاريخ، ويُخفى من القوائم.`)) return;

    setBusy(button, true);
    try {
      await archiveEntity(client, spec.table, id);
      announce(`تمت أرشفة ${spec.label}.`);
      await load();
    } catch (error) {
      if (errorHost) {
        errorHost.textContent = error instanceof ApiClientError ? error.message : 'تعذّرت الأرشفة.';
        errorHost.hidden = false;
      }
    } finally {
      setBusy(button, false);
    }
  });

  searchInput?.addEventListener('input', () => Object.keys(ENTITIES).forEach(render));
  showArchived?.addEventListener('change', () => Object.keys(ENTITIES).forEach(render));

  return await load();
}

/** إعادة التسمية — نفس صفحة الأماكن، بلا حذف. */
export async function renameEntity({ client, kind, id, name }) {
  const spec = ENTITIES[kind];
  if (!spec) throw new ApiClientError('UNKNOWN_ENTITY', 'نوع غير معروف.');
  return await updateEntity(client, spec.table, id, { [spec.nameField]: String(name).trim() });
}
