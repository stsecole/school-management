import { db } from '@/lib/db';
import { cookies } from 'next/headers';
import crypto from 'crypto';

export interface SessionUser {
  id: string;
  username: string;
  name: string;
  role: 'director' | 'employee';
  canManageTimetable: boolean;
  branchId?: string | null;
}

// ============ توقيع الجلسة (HMAC-SHA256) ============
// الجلسة موقّعة ولها مدة صلاحية — تعديل الكوكي يدوياً يبطل التوقيع ويُرفض.
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 أيام (مطابقة لـ maxAge في الكوكي)
let cachedSecret: string | null = null;

/**
 * مفتاح التوقيع: متغير البيئة SESSION_SECRET إن وُجد،
 * وإلا يُولَّد عشوائياً مرة واحدة ويُحفظ في جدول الإعدادات.
 */
async function getSigningSecret(): Promise<string> {
  if (cachedSecret) return cachedSecret;
  if (process.env.SESSION_SECRET) {
    cachedSecret = process.env.SESSION_SECRET;
    return cachedSecret;
  }
  const setting = await db.setting.findUnique({ where: { key: 'session_secret' } });
  if (setting?.value) {
    cachedSecret = setting.value;
    return cachedSecret;
  }
  // أول تشغيل: توليد مفتاح عشوائي وحفظه
  const secret = crypto.randomBytes(32).toString('hex');
  await db.setting.upsert({
    where: { key: 'session_secret' },
    update: {},
    create: { key: 'session_secret', value: secret },
  });
  cachedSecret = secret;
  return cachedSecret;
}

function hmac(payloadB64: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('hex');
}

/**
 * Create a signed session cookie value (payload + '.' + HMAC signature).
 */
export async function signSession(user: SessionUser): Promise<string> {
  const secret = await getSigningSecret();
  const payload = { ...user, exp: Date.now() + SESSION_TTL_MS };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64');
  return `${payloadB64}.${hmac(payloadB64, secret)}`;
}

/**
 * Get the current logged-in user from the signed session cookie.
 * يرفض الكوكي غير الموقّع (الجلسات القديمة) والمعدّل والمنتهي الصلاحية.
 */
export async function getSession(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get('session');
  if (!sessionCookie) return null;
  try {
    const [payloadB64, sig] = sessionCookie.value.split('.');
    if (!payloadB64 || !sig) return null;
    const expected = Buffer.from(hmac(payloadB64, await getSigningSecret()), 'hex');
    const received = Buffer.from(sig, 'hex');
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64').toString());
    if (typeof parsed?.exp !== 'number' || Date.now() > parsed.exp) return null;
    return parsed as SessionUser;
  } catch {
    return null;
  }
}

/**
 * Require authentication. Returns the user or throws a 401 response.
 */
export async function requireAuth(): Promise<SessionUser> {
  const user = await getSession();
  if (!user) {
    throw new Error('UNAUTHORIZED');
  }
  return user;
}

/**
 * Require director role. Use this for finance endpoints.
 */
export async function requireDirector(): Promise<SessionUser> {
  const user = await requireAuth();
  if (user.role !== 'director') {
    throw new Error('FORBIDDEN');
  }
  return user;
}

/**
 * Require timetable management access.
 * Allowed for: directors (always) OR employees with canManageTimetable=true.
 */
export async function requireTimetableManage(): Promise<SessionUser> {
  const user = await requireAuth();
  if (user.role === 'director') return user;
  if (user.canManageTimetable) return user;
  throw new Error('FORBIDDEN');
}

/**
 * Verify the finance password against the stored setting.
 */
export async function verifyFinancePassword(password: string): Promise<boolean> {
  const setting = await db.setting.findUnique({ where: { key: 'finance_password' } });
  return setting?.value === password;
}

/**
 * Check finance access: the user must be a director AND must have an active
 * finance_auth cookie issued in their name (after entering the finance password).
 */
export async function requireFinanceAccess(): Promise<SessionUser> {
  const user = await requireAuth();
  if (user.role !== 'director') {
    throw new Error('FORBIDDEN');
  }
  const cookieStore = await cookies();
  const financeCookie = cookieStore.get('finance_auth')?.value;
  if (!financeCookie || financeCookie !== user.id) {
    throw new Error('FINANCE_AUTH_REQUIRED');
  }
  return user;
}

// encodeSession القديمة (غير الموقّعة) أُزيلت — استخدم signSession أعلاه
