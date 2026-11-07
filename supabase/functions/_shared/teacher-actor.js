/**
 * حارس «فاعل مساحة» — المدرس المالك أو المساعد.
 *
 * الدور يُقرأ من قاعدة البيانات (`svc_profile_context`)، لا من الـJWT ولا من جسم
 * الطلب: التوكن قد يحمل دورًا قديمًا. هذه الدالة تتحقق من **الهوية والحالة** فقط؛
 * أما **الصلاحية على فعل/مجموعة محددة** فتُفرض داخل دوال SQL (0014/0017)، لأن
 * المتصفح ليس جهة حكم.
 */
import { apiError } from './errors.js';
import { requireSession } from './auth.js';

export const WORKSPACE_ROLES = Object.freeze(['teacher', 'assistant']);

/**
 * @param {{auth: {getUser: Function}, rpc: Function}} db
 * @param {string|null} token
 */
export async function requireWorkspaceActor(db, token) {
  const session = await requireSession(db, token);

  const { data, error } = await db.rpc('svc_profile_context', { p_user_id: session.userId });
  if (error) throw apiError('UPSTREAM_UNAVAILABLE', { details: 'profile-context' });

  const profile = Array.isArray(data) ? data[0] : data;

  /** الهوية معروفة حتى عند الرفض ⇒ يُدقَّق الرفض بفاعله الحقيقي (F-22). */
  const deny = (code, details) => {
    const failure = apiError(code, { details });
    failure.actorUserId = session.userId;
    throw failure;
  };

  if (!profile || typeof profile !== 'object' || profile.user_id === null || profile.user_id === undefined) {
    deny('FORBIDDEN', 'no-profile');
  }
  if (!WORKSPACE_ROLES.includes(profile.role)) deny('FORBIDDEN', 'not-workspace-actor');
  if (profile.status !== 'active') deny('ACCOUNT_DISABLED', profile.status);

  return { ...session, profile };
}

/**
 * هل الفاعل مدرس مالك؟ (المساعد لا يدير المساعدين ولا يعدّل بياناته الأكاديمية)
 * @param {{role: string}} profile
 */
export function isWorkspaceTeacher(profile) {
  return profile?.role === 'teacher';
}
