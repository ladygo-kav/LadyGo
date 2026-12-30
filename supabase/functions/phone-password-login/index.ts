import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const normalizeRussianPhone = (value: unknown) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 11 && (digits.startsWith("7") || digits.startsWith("8"))) {
    return digits.slice(1);
  }
  return digits.length === 10 ? digits : "";
};

const profilePriority = (profile: any) => {
  if (profile?.is_super_admin === true) return 300;
  if (profile?.role === "admin") return 200;
  if (profile?.role === "driver") return 100;
  return 0;
};

const attempts = new Map<string, { count: number; resetAt: number }>();
const MAX_ATTEMPTS = 8;
const WINDOW_MS = 10 * 60 * 1000;

function allowAttempt(key: string, maximum = MAX_ATTEMPTS) {
  const now = Date.now();
  const current = attempts.get(key);
  if (!current || current.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  if (current.count >= maximum) return false;
  current.count += 1;
  return true;
}

function sessionPayload(session: any) {
  return {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in,
    token_type: session.token_type,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Некорректный запрос." }, 400);
  }

  const action = String(body?.action || "login");
  const isPasswordReset = action === "request_password_reset";
  if (action !== "login" && !isPasswordReset) return json({ error: "Неизвестное действие авторизации." }, 400);
  const phoneDigits = normalizeRussianPhone(body?.phone);
  const password = typeof body?.password === "string" ? body.password : "";
  if (phoneDigits.length !== 10 || (!isPasswordReset && (password.length < 6 || password.length > 128)))
    return json({ error: "Проверьте номер телефона и пароль." }, 400);
  const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const rateKey = ip + ":" + phoneDigits + (isPasswordReset ? ":reset" : ":login");
  if (!allowAttempt(rateKey, isPasswordReset ? 2 : MAX_ATTEMPTS))
    return json({ error: isPasswordReset ? "Слишком много запросов на восстановление. Подождите 10 минут." : "Слишком много попыток. Попробуйте позже." }, 429);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    console.error("Phone login is missing required server environment configuration.");
    return json({ error: "Сервис входа временно недоступен." }, 503);
  }

  const service = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  try {
    const { data: profiles, error: profileError } = await service
      .from("profiles")
      .select("id, phone, role, is_super_admin, created_at, email")
      .not("phone", "is", null)
      .range(0, 1999);

    if (profileError) throw profileError;

    const matchingProfiles = (profiles || [])
      .filter((profile: any) => normalizeRussianPhone(profile.phone) === phoneDigits)
      .sort((a: any, b: any) =>
        profilePriority(b) - profilePriority(a)
        || String(a.created_at || "").localeCompare(String(b.created_at || ""))
        || String(a.id).localeCompare(String(b.id))
      );

    if (matchingProfiles.length > 12) {
      return json({ error: "Слишком много старых профилей с этим номером. Обратитесь в поддержку." }, 409);
    }

    if (isPasswordReset) {
      const confirmedEmails = new Set<string>();
      const attemptedResetIds = new Set<string>();
      const considerResetUser = (user:any, linkedProfilePhone?:unknown) => {
        if (!user?.id || attemptedResetIds.has(String(user.id))) return;
        attemptedResetIds.add(String(user.id));
        const authPhone = normalizeRussianPhone(user.phone)
          || normalizeRussianPhone(user.user_metadata?.phone)
          || normalizeRussianPhone(user.app_metadata?.phone);
        const synthetic = String(user.email || "").match(/^phone-(\d{10})@auth\.ladygo\.app$/i);
        const profilePhone = normalizeRussianPhone(linkedProfilePhone);
        const matches = authPhone === phoneDigits || synthetic?.[1] === phoneDigits
          || (!authPhone && !synthetic && profilePhone === phoneDigits);
        if (!matches) return;
        const email = String(user.email || "").trim();
        if (email && !synthetic && user.email_confirmed_at) confirmedEmails.add(email.toLowerCase());
      };
      for (const profile of matchingProfiles) {
        const { data: userResult } = await service.auth.admin.getUserById(String(profile.id));
        if (userResult?.user) considerResetUser(userResult.user, profile.phone);
      }
      if (confirmedEmails.size === 0) {
        const { data: authUsers, error: authUsersError } = await service.auth.admin.listUsers({ page: 1, perPage: 1000 });
        if (authUsersError) throw authUsersError;
        for (const user of authUsers?.users || []) considerResetUser(user);
      }
      if (confirmedEmails.size === 1) {
        const email = [...confirmedEmails][0];
        const resetClient = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });
        const { error: resetError } = await resetClient.auth.resetPasswordForEmail(email);
        if (resetError) {
          const code = String((resetError as any)?.code || "");
          const status = Number((resetError as any)?.status || 0);
          if (status === 429 || code === "over_email_send_rate_limit")
            return json({ error: "Почтовый лимит восстановления Supabase исчерпан. Ссылка не отправлена. Настройте SMTP или повторите после сброса лимита." }, 429);
          throw resetError;
        }
      }
      return json({ ok: true, message: "Если к номеру привязан один подтверждённый email, ссылка отправлена. Проверьте входящие и папку «Спам»." });
    }

    const attemptedUserIds = new Set<string>();
    let lastAuthFailure: { status: number; code: string } | null = null;

    // Resolve profile-to-Auth links concurrently. The old sequential loop made
    // every duplicate/legacy phone profile add another network round trip.
    const resolvedProfileUsers = await Promise.all(
      matchingProfiles.map(async (profile: any) => {
        const { data, error } = await service.auth.admin.getUserById(String(profile.id));
        return error || !data?.user ? null : { profile, user: data.user };
      }),
    );

    for (const resolved of resolvedProfileUsers) {
      if (!resolved) continue;
      const { profile, user } = resolved;
      attemptedUserIds.add(String(user.id));
      const authPhone = normalizeRussianPhone(user.phone);
      const syntheticPhoneMatch = String(user.email || "").match(/^phone-(\d{10})@auth\.ladygo\.app$/i);

      // Ignore stale profile.phone links when the Auth identity itself proves
      // that the account belongs to another number. This prevents a duplicate
      // passenger profile from shadowing the real admin identity for this phone.
      if (authPhone && authPhone !== phoneDigits) continue;
      if (syntheticPhoneMatch && syntheticPhoneMatch[1] !== phoneDigits) continue;

      let session = null;
      if (user.email) {
        const candidate = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });
        const { data, error } = await candidate.auth.signInWithPassword({
          email: user.email,
          password,
        });
        if (!error && data?.session) session = data.session;
        else if (error) lastAuthFailure = {
          status: Number((error as any)?.status || 0),
          code: String((error as any)?.code || "AUTH_REJECTED"),
        };
      }

      if (!session && !user.email && authPhone === phoneDigits) {
        const phoneClient = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });
        const { data, error } = await phoneClient.auth.signInWithPassword({
          phone: "+7" + phoneDigits,
          password,
        });
        if (!error && data?.session) session = data.session;
        else if (error) lastAuthFailure = {
          status: Number((error as any)?.status || 0),
          code: String((error as any)?.code || "AUTH_REJECTED"),
        };
      }

      if (session) {
        attempts.delete(rateKey);
        return json(sessionPayload(session));
      }
    }

    // Older LadyGo accounts may have a valid Auth identity but a missing,
    // formatted differently, or stale public.profiles.phone link. Search Auth
    // identities as a bounded fallback so those users are not locked out just
    // because the profile table did not contain a matching phone row.
    const { data: authUsers, error: authUsersError } = await service.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    });
    if (authUsersError) throw authUsersError;

    const authPhoneMatches = (authUsers?.users || []).filter((user: any) => {
      if (!user?.id || attemptedUserIds.has(String(user.id))) return false;
      const actualPhone = normalizeRussianPhone(user.phone)
        || normalizeRussianPhone(user.user_metadata?.phone)
        || normalizeRussianPhone(user.app_metadata?.phone);
      const syntheticPhone = String(user.email || "").match(/^phone-(\d{10})@auth\.ladygo\.app$/i);
      return actualPhone === phoneDigits || syntheticPhone?.[1] === phoneDigits;
    });

    for (const user of authPhoneMatches) {
      let session = null;
      if (user.email) {
        const candidate = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });
        const { data, error } = await candidate.auth.signInWithPassword({
          email: user.email,
          password,
        });
        if (!error && data?.session) session = data.session;
        else if (error) lastAuthFailure = {
          status: Number((error as any)?.status || 0),
          code: String((error as any)?.code || "AUTH_REJECTED"),
        };
      }
      if (!session && !user.email && normalizeRussianPhone(user.phone) === phoneDigits) {
        const phoneClient = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });
        const { data, error } = await phoneClient.auth.signInWithPassword({
          phone: "+7" + phoneDigits,
          password,
        });
        if (!error && data?.session) session = data.session;
        else if (error) lastAuthFailure = {
          status: Number((error as any)?.status || 0),
          code: String((error as any)?.code || "AUTH_REJECTED"),
        };
      }
      if (session) {
        attempts.delete(rateKey);
        return json(sessionPayload(session));
      }
    }

    console.info("LadyGo phone login rejected", {
      profileCandidates: matchingProfiles.length,
      authFallbackCandidates: authPhoneMatches.length,
      authStatus: lastAuthFailure?.status || 0,
      authCode: lastAuthFailure?.code || "NO_MATCHING_AUTH_IDENTITY",
    });
    return json({ error: "Номер телефона или пароль указаны неверно." }, 401);
  } catch (error) {
    console.error("LadyGo phone login failed:", error instanceof Error ? error.message : "unknown error");
    return json({ error: "Не удалось выполнить вход. Проверьте подключение и повторите попытку." }, 502);
  }
});
