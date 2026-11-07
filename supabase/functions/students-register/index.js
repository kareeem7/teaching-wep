/**
 * students-register — مسارات ملف الطالب (المرحلة ٠٤).
 *
 * الأفعال:
 *   • register        : تسجيل طالب محلي (قد يكون بلا حساب: pending_link).
 *   • update          : تعديل حقول بيضاء فقط — التنبيه بالتكرار يعود في الرد ولا يُدمج شيء.
 *   • archive         : أرشفة بالحالة (لا حذف)، وتُغلق عضوياته السارية.
 *   • link-invitation : دعوة ربط حساب لطالب محلي؛ الرمز الخام يُعرض مرة واحدة.
 *
 * ما لا تفعله:
 *   • لا تقرر صلاحية: كل قرار (النطاق، الصلاحية، المجموعة) داخل دوال SQL في 0013/0017.
 *   • لا تحذف ملف طالب ولا تكتب حضورًا أو درجات.
 *   • لا تُعيد بصمة الرمز — الخادم يحتفظ بالبصمة فقط.
 */
import { apiError, okResponse, toErrorResponse, logError, newRequestId, apiErrorFromDb } from '../_shared/errors.js';
import { parseAllowlist, preflightResponse, corsHeaders } from '../_shared/cors.js';
import { createDb, readEnv, requireEnv } from '../_shared/db.js';
import {
  bearerToken,
  buildLink,
  clientIp,
  guardRequest,
  hashToken,
  normalizePhone,
  normalizeStudentCode,
  randomToken,
  readJson,
} from '../_shared/auth.js';
import { requireWorkspaceActor } from '../_shared/teacher-actor.js';
import { enforceRateLimit } from '../_shared/rate-limit.js';
import { auditDenied, hashIp } from '../_shared/audit.js';

const ACTIONS = Object.freeze(new Set(['register', 'update', 'archive', 'link-invitation']));
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINK_PATH = '/pages/auth/accept-invitation.html';
const MAX_LINK_TTL_HOURS = 168;

/** @param {unknown} value */
function isUuid(value) {
  return typeof value === 'string' && UUID_SHAPE.test(value);
}

/** @param {unknown} value */
function optionalText(value, max) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) throw apiError('INVALID_INPUT', { details: 'text-too-long' });
  return trimmed;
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
    const appBase = readEnv(env, 'APP_BASE_URL') ?? '';

    db = deps.db ?? createDb({ baseUrl, serviceRoleKey: serviceKey, fetchImpl: deps.fetchImpl });
    const nowMs = deps.nowMs ?? Date.now();
    ipHash = await hashIp(clientIp(request), rateSecret);

    const token = bearerToken(request);
    if (!token) throw apiError('INVALID_SESSION');

    const body = await readJson(request, 16384);
    const action = typeof body.action === 'string' ? body.action : '';
    if (!ACTIONS.has(action)) throw apiError('INVALID_INPUT', { details: 'unknown-action' });

    // دعوة الربط تُنشأ من الفاعل المساحي؛ أما مراجعتها فليست هنا.
    const session = await requireWorkspaceActor(db, token);
    actorId = session.userId;

    // المدرس المالك: مساحته هي معرّفه. المساعد يمرّر teacher_id من اختيار المساحة،
    // و`app.*` تتحقق من نطاقه في SQL — لا يُقبل معرّف من المتصفح بلا فحص.
    const teacherId = isUuid(body.teacher_id) ? body.teacher_id : session.userId;
    if (action !== 'update' && action !== 'archive' && !isUuid(teacherId)) {
      throw apiError('INVALID_INPUT', { details: 'teacher_id' });
    }

    if (action === 'register') {
      await enforceRateLimit(db, { route: 'students:register', key: `students:register:${session.userId}`, nowMs });

      const fullName = optionalText(body.full_name, 120);
      if (!fullName || fullName.length < 2) throw apiError('INVALID_INPUT', { details: 'full_name' });

      const code = normalizeStudentCode(body.local_code);
      if (!code?.ok) throw apiError('INVALID_INPUT', { details: 'local_code' });

      const phone = body.phone ? normalizePhone(body.phone, { defaultCountry: '20' }) : null;
      if (phone && (!phone.ok || !phone.e164)) throw apiError('INVALID_INPUT', { details: 'phone' });

      const guardian = body.guardian_phone ? normalizePhone(body.guardian_phone, { defaultCountry: '20' }) : null;
      if (guardian && (!guardian.ok || !guardian.e164)) throw apiError('INVALID_INPUT', { details: 'guardian_phone' });

      const gradeId = body.grade_id === null || body.grade_id === undefined || body.grade_id === '' ? null : body.grade_id;
      if (gradeId !== null && !isUuid(gradeId)) throw apiError('INVALID_INPUT', { details: 'grade_id' });

      const { data, error } = await db.rpc('svc_student_register', {
        p_actor: session.userId,
        p_teacher_id: teacherId,
        p_full_name: fullName,
        p_local_code: code.code,
        p_phone: phone?.e164 ?? null,
        p_guardian_phone: guardian?.e164 ?? null,
        p_grade_id: gradeId,
        p_notes: optionalText(body.notes, 2000),
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        {
          action,
          student_profile_id: data?.student_profile_id ?? null,
          status: data?.status ?? null,
          // تنبيه فقط: لا دمج تلقائي بالهاتف مهما تشابهت الأرقام.
          duplicates: data?.duplicates ?? [],
        },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    if (action === 'update') {
      await enforceRateLimit(db, { route: 'students:update', key: `students:update:${session.userId}`, nowMs });

      if (!isUuid(body.student_profile_id)) throw apiError('INVALID_INPUT', { details: 'student_profile_id' });
      const patch = body.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw apiError('INVALID_INPUT', { details: 'patch' });
      }

      const { data, error } = await db.rpc('svc_student_update', {
        p_actor: session.userId,
        p_student_profile_id: body.student_profile_id,
        p_patch: patch,
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        { action, student_profile_id: data?.student_profile_id ?? null, duplicates: data?.duplicates ?? [] },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    if (action === 'archive') {
      await enforceRateLimit(db, { route: 'students:archive', key: `students:archive:${session.userId}`, nowMs });

      if (!isUuid(body.student_profile_id)) throw apiError('INVALID_INPUT', { details: 'student_profile_id' });

      const { data, error } = await db.rpc('svc_entity_archive', {
        p_actor: session.userId,
        p_entity: 'student',
        p_id: body.student_profile_id,
        p_reason: optionalText(body.reason, 300),
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        { action, student_profile_id: data?.id ?? null, status: data?.status ?? null },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    // link-invitation
    await enforceRateLimit(db, { route: 'students:link', key: `students:link:${session.userId}`, nowMs });

    if (!isUuid(body.student_profile_id)) throw apiError('INVALID_INPUT', { details: 'student_profile_id' });

    const ttlRaw = Number(body.ttl_hours ?? 72);
    const ttlHours = Number.isFinite(ttlRaw) ? Math.min(Math.max(Math.trunc(ttlRaw), 1), MAX_LINK_TTL_HOURS) : 72;

    const linkToken = randomToken();
    const tokenHash = await hashToken(linkToken, rateSecret);

    const { data, error } = await db.rpc('svc_student_link_invitation', {
      p_actor: session.userId,
      p_student_profile_id: body.student_profile_id,
      p_token_hash: tokenHash,
      p_ttl_hours: ttlHours,
    });
    if (error) throw apiErrorFromDb(error);

    return okResponse(
      {
        action,
        invitation_id: data?.invitation_id ?? null,
        expires_at: data?.expires_at ?? null,
        link: buildLink(appBase, LINK_PATH, linkToken),
      },
      { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
    );
  } catch (error) {
    const failedActor = error?.actorUserId ?? actorId;
    if (db && failedActor && (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_SESSION' || error?.code === 'ACCOUNT_DISABLED')) {
      await auditDenied(db, {
        action: 'students.register.denied',
        actor: failedActor,
        reason: error.code,
        ipHash,
      });
    }
    logError('students-register', error, { requestId, actor: actorId });
    return toErrorResponse(error, {
      corsHeaders: corsHeaders(request.headers.get('origin'), allowlist),
      requestId,
    });
  }
}

if (typeof Deno !== 'undefined') {
  Deno.serve((request) => handler(request));
}
