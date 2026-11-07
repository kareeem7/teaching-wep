/**
 * groups-transfer — عضويات المجموعات والتحويل (المرحلة ٠٤).
 *
 * الأفعال:
 *   • add      : إضافة طالب/طلاب إلى مجموعة (المكرر يُتخطّى لا يُفشل الطلب).
 *   • remove   : سحب عضوية بإغلاق `left_at` — الصف التاريخي يبقى.
 *   • transfer : تحويل في معاملة واحدة: إغلاق المصدر + فتح الهدف، بلا محو ماضٍ.
 *   • archive  : أرشفة مجموعة بالحالة، وتُغلق عضوياتها السارية في تاريخها.
 *
 * الحدود:
 *   • لا قرار صلاحية هنا: `0017` تتحقق من المدرس المالك أو مساعد يملك
 *     `groups:write` على **المجموعة نفسها**، وترمي 42501 قبل أي كتابة.
 *   • لا حذف لصفوف: كل سحب إغلاق بتاريخ.
 */
import { apiError, okResponse, toErrorResponse, logError, newRequestId, apiErrorFromDb } from '../_shared/errors.js';
import { parseAllowlist, preflightResponse, corsHeaders } from '../_shared/cors.js';
import { createDb, readEnv, requireEnv } from '../_shared/db.js';
import { bearerToken, clientIp, guardRequest, readJson } from '../_shared/auth.js';
import { requireWorkspaceActor } from '../_shared/teacher-actor.js';
import { enforceRateLimit } from '../_shared/rate-limit.js';
import { auditDenied, hashIp } from '../_shared/audit.js';

const ACTIONS = Object.freeze(new Set(['add', 'remove', 'transfer', 'archive']));
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STUDENTS_PER_CALL = 50;

/** @param {unknown} value */
function isUuid(value) {
  return typeof value === 'string' && UUID_SHAPE.test(value);
}

/**
 * يتحقق من مصفوفة معرّفات ويُزيل التكرار.
 * @param {unknown} value
 * @param {string} field
 */
function uuidList(value, field) {
  if (!Array.isArray(value) || value.length === 0) throw apiError('INVALID_INPUT', { details: field });
  if (value.length > MAX_STUDENTS_PER_CALL) throw apiError('INVALID_INPUT', { details: `${field}-too-many` });
  const unique = [...new Set(value)];
  for (const id of unique) {
    if (!isUuid(id)) throw apiError('INVALID_INPUT', { details: field });
  }
  return unique;
}

/**
 * @param {Request} request
 * @param {{env?: Record<string, string>, fetchImpl?: typeof fetch, nowMs?: number, db?: object}} [deps]
 */
export async function handler(request, deps = {}) {
  const requestId = newRequestId();
  const env = deps.env ?? globalThis.Deno?.env ?? {};
  const allowlist = parseAllowlist(readEnv(env, 'APP_ALLOWED_ORIGINS'));

  if (request.method === 'OPTIONS') return preflightResponse(request, allowlist);

  /** @type {object|null} */
  let db = null;
  let actorId = null;
  let ipHash = null;

  try {
    guardRequest(request, allowlist);

    const baseUrl = requireEnv(env, 'SUPABASE_URL');
    const serviceKey = requireEnv(env, 'SUPABASE_SERVICE_ROLE_KEY');
    const rateSecret = requireEnv(env, 'RATE_LIMIT_SECRET');

    db = deps.db ?? createDb({ baseUrl, serviceRoleKey: serviceKey, fetchImpl: deps.fetchImpl });
    const nowMs = deps.nowMs ?? Date.now();
    ipHash = await hashIp(clientIp(request), rateSecret);

    const token = bearerToken(request);
    if (!token) throw apiError('INVALID_SESSION');

    const body = await readJson(request, 16384);
    const action = typeof body.action === 'string' ? body.action : '';
    if (!ACTIONS.has(action)) throw apiError('INVALID_INPUT', { details: 'unknown-action' });

    const session = await requireWorkspaceActor(db, token);
    actorId = session.userId;

    if (action === 'add') {
      await enforceRateLimit(db, { route: 'groups:write', key: `groups:add:${session.userId}`, nowMs });

      if (!isUuid(body.group_id)) throw apiError('INVALID_INPUT', { details: 'group_id' });
      const studentIds = uuidList(body.student_ids ?? (body.student_id ? [body.student_id] : null), 'student_ids');

      const { data, error } = await db.rpc('svc_group_member_add', {
        p_actor: session.userId,
        p_group_id: body.group_id,
        p_student_profile_ids: studentIds,
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        { action, group_id: data?.group_id ?? null, added: data?.added ?? 0, skipped: data?.skipped ?? 0 },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    if (action === 'remove') {
      await enforceRateLimit(db, { route: 'groups:write', key: `groups:remove:${session.userId}`, nowMs });

      if (!isUuid(body.group_id)) throw apiError('INVALID_INPUT', { details: 'group_id' });
      if (!isUuid(body.student_id)) throw apiError('INVALID_INPUT', { details: 'student_id' });

      const { data, error } = await db.rpc('svc_group_member_remove', {
        p_actor: session.userId,
        p_group_id: body.group_id,
        p_student_profile_id: body.student_id,
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        { action, group_id: data?.group_id ?? null, closed: data?.closed ?? 0 },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    if (action === 'transfer') {
      await enforceRateLimit(db, { route: 'groups:write', key: `groups:transfer:${session.userId}`, nowMs });

      if (!isUuid(body.student_id)) throw apiError('INVALID_INPUT', { details: 'student_id' });
      const toGroups = uuidList(body.to_group_ids, 'to_group_ids');
      const fromGroups = Array.isArray(body.from_group_ids) && body.from_group_ids.length > 0
        ? uuidList(body.from_group_ids, 'from_group_ids')
        : null;

      const { data, error } = await db.rpc('svc_group_member_transfer', {
        p_actor: session.userId,
        p_student_profile_id: body.student_id,
        p_to_group_ids: toGroups,
        p_from_group_ids: fromGroups,
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        { action, closed: data?.closed ?? 0, opened: data?.opened ?? 0, to: data?.to ?? toGroups },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    // archive
    await enforceRateLimit(db, { route: 'groups:write', key: `groups:archive:${session.userId}`, nowMs });

    if (!isUuid(body.group_id)) throw apiError('INVALID_INPUT', { details: 'group_id' });

    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : null;

    const { data, error } = await db.rpc('svc_entity_archive', {
      p_actor: session.userId,
      p_entity: 'group',
      p_id: body.group_id,
      p_reason: reason && reason.length > 0 ? reason : null,
    });
    if (error) throw apiErrorFromDb(error);

    return okResponse(
      { action, group_id: data?.id ?? null, status: data?.status ?? null },
      { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
    );
  } catch (error) {
    const failedActor = error?.actorUserId ?? actorId;
    if (db && failedActor && (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_SESSION' || error?.code === 'ACCOUNT_DISABLED')) {
      await auditDenied(db, {
        action: 'groups.transfer.denied',
        actor: failedActor,
        reason: error.code,
        ipHash,
      });
    }
    logError('groups-transfer', error, { requestId, actor: actorId });
    return toErrorResponse(error, {
      corsHeaders: corsHeaders(request.headers.get('origin'), allowlist),
      requestId,
    });
  }
}

if (typeof Deno !== 'undefined') {
  Deno.serve((request) => handler(request));
}
