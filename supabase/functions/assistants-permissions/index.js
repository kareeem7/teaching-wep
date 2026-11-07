/**
 * assistants-permissions — إدارة المساعدين وصلاحياتهم (المرحلة ٠٤).
 *
 * الأفعال:
 *   • invite     : دعوة مساعد برقم هاتف + صلاحيات أولية؛ رابط يُعرض مرة واحدة.
 *   • preview    : «مراجعة قبل الحفظ» — فرق الصلاحيات بلا أي كتابة.
 *   • set        : استبدال كامل للصلاحيات بعد تحقق كامل (لا كتابة جزئية).
 *   • set-status : تفعيل / إيقاف / سحب، والسحب يحتاج سببًا ≥٥ أحرف.
 *
 * الحدود:
 *   • المدرس المالك فقط: `0014` تتحقق عبر `app.is_workspace_teacher` وترمي 42501،
 *     فلا يستطيع مساعد أن يرفع صلاحية نفسه أو يدعو مساعدًا.
 *   • النطاق يُفحص في SQL: كل مجموعة في الصلاحيات يجب أن تكون لمساحة المدرس.
 *   • الصلاحية تسري فورًا لأن كل سياسة RLS تقرأ حالة العضوية لحظيًا.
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
  randomToken,
  readJson,
} from '../_shared/auth.js';
import { requireWorkspaceActor, isWorkspaceTeacher } from '../_shared/teacher-actor.js';
import { enforceRateLimit } from '../_shared/rate-limit.js';
import { auditDenied, hashIp } from '../_shared/audit.js';

const ACTIONS = Object.freeze(new Set(['invite', 'preview', 'set', 'set-status']));
const STATUSES = Object.freeze(new Set(['active', 'suspended', 'revoked']));
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TTL_HOURS = 168;

/** @param {unknown} value */
function isUuid(value) {
  return typeof value === 'string' && UUID_SHAPE.test(value);
}

/**
 * شكل الصلاحيات: { "groups:read": ["uuid", …], … } — مصفوفة معرّفات مجموعات.
 * التحقق النهائي في SQL (`assistant_action_allowed` + `assert_group_scope`).
 * @param {unknown} value
 */
function permissionsShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw apiError('INVALID_INPUT', { details: 'permissions' });
  }
  /** @type {Record<string, string[]>} */
  const clean = {};
  for (const [action, scope] of Object.entries(value)) {
    if (!Array.isArray(scope)) throw apiError('INVALID_INPUT', { details: `scope:${action}` });
    for (const groupId of scope) {
      if (!isUuid(groupId)) throw apiError('INVALID_INPUT', { details: `group:${action}` });
    }
    clean[action] = [...new Set(scope)];
  }
  return clean;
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

    const session = await requireWorkspaceActor(db, token);
    actorId = session.userId;

    // المساعد لا يدير المساعدين: المنع هنا رسالة واضحة، والحكم النهائي في SQL.
    if (!isWorkspaceTeacher(session.profile)) throw apiError('FORBIDDEN', { details: 'teacher-only' });

    if (action === 'invite') {
      await enforceRateLimit(db, { route: 'assistants:invite', key: `assistants:invite:${session.userId}`, nowMs });

      const phone = normalizePhone(body.phone, { defaultCountry: '20' });
      if (!phone.ok || !phone.e164) throw apiError('INVALID_INPUT', { details: 'phone' });

      const ttlRaw = Number(body.ttl_hours ?? 72);
      const ttlHours = Number.isFinite(ttlRaw) ? Math.min(Math.max(Math.trunc(ttlRaw), 1), MAX_TTL_HOURS) : 72;

      const permissionInput = body.permissions === null || body.permissions === undefined ? {} : permissionsShape(body.permissions);
      const inviteToken = randomToken();
      const tokenHash = await hashToken(inviteToken, rateSecret);

      const { data, error } = await db.rpc('svc_assistant_invite', {
        p_actor: session.userId,
        p_teacher_id: session.userId,
        p_phone_e164: phone.e164,
        p_token_hash: tokenHash,
        p_ttl_hours: ttlHours,
        p_permissions: permissionInput,
      });
      if (error) throw apiErrorFromDb(error);

      return okResponse(
        {
          action,
          invitation_id: data?.invitation_id ?? null,
          expires_at: data?.expires_at ?? null,
          // يُعرض مرة واحدة؛ الخادم يحتفظ بالبصمة فقط.
          invite_link: buildLink(appBase, '/pages/auth/accept-invitation.html', inviteToken),
        },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    if (action === 'preview' || action === 'set') {
      await enforceRateLimit(db, {
        route: 'assistants:permissions',
        key: `assistants:permissions:${session.userId}`,
        nowMs,
      });

      if (!isUuid(body.membership_id)) throw apiError('INVALID_INPUT', { details: 'membership_id' });
      const permissions = permissionsShape(body.permissions ?? {});

      const rpcName = action === 'preview' ? 'svc_assistant_preview_permissions' : 'svc_assistant_set_permissions';
      const { data, error } = await db.rpc(rpcName, {
        p_actor: session.userId,
        p_membership_id: body.membership_id,
        p_permissions: permissions,
      });
      if (error) throw apiErrorFromDb(error);

      if (action === 'preview') {
        // معاينة فقط: لا كتابة ولا تدقيق — القراءة الآمنة للفرق.
        return okResponse(
          {
            action,
            membership_id: data?.membership_id ?? body.membership_id,
            current: data?.current ?? {},
            proposed: data?.proposed ?? permissions,
            added: data?.added ?? [],
            removed: data?.removed ?? [],
            changed: data?.changed ?? [],
          },
          { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
        );
      }

      return okResponse(
        {
          action,
          membership_id: data?.membership_id ?? body.membership_id,
          actions_count: data?.actions_count ?? Object.keys(permissions).length,
        },
        { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
      );
    }

    // set-status
    await enforceRateLimit(db, { route: 'assistants:status', key: `assistants:status:${session.userId}`, nowMs });

    if (!isUuid(body.membership_id)) throw apiError('INVALID_INPUT', { details: 'membership_id' });
    if (!STATUSES.has(body.status)) throw apiError('INVALID_INPUT', { details: 'status' });

    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    // الحكم النهائي في SQL (`reason-required` ≥٥)؛ هذا فحص مبكر لرسالة أوضح.
    if (body.status === 'revoked' && reason.length < 5) {
      throw apiError('INVALID_INPUT', { details: 'reason' });
    }

    const { data, error } = await db.rpc('svc_assistant_set_status', {
      p_actor: session.userId,
      p_membership_id: body.membership_id,
      p_status: body.status,
      p_reason: reason.length > 0 ? reason.slice(0, 300) : null,
    });
    if (error) throw apiErrorFromDb(error);

    return okResponse(
      {
        action,
        membership_id: data?.membership_id ?? null,
        status: data?.status ?? null,
        changed: data?.changed ?? false,
      },
      { corsHeaders: corsHeaders(request.headers.get('origin'), allowlist) },
    );
  } catch (error) {
    const failedActor = error?.actorUserId ?? actorId;
    if (db && failedActor && (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_SESSION' || error?.code === 'ACCOUNT_DISABLED')) {
      await auditDenied(db, {
        action: 'assistants.permissions.denied',
        actor: failedActor,
        reason: error.code,
        detail: error.details ?? null,
        ipHash,
      });
    }
    logError('assistants-permissions', error, { requestId, actor: actorId });
    return toErrorResponse(error, {
      corsHeaders: corsHeaders(request.headers.get('origin'), allowlist),
      requestId,
    });
  }
}

if (typeof Deno !== 'undefined') {
  Deno.serve((request) => handler(request));
}
