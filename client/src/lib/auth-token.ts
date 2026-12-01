let currentAccessToken: string | null = null;
let refreshPromise: Promise<string | null> | null = null;

type AuthFailureHandler = () => void;
const authFailureHandlers: Set<AuthFailureHandler> = new Set();

export function getAccessToken(): string | null {
  return currentAccessToken;
}

export function setAccessToken(token: string | null): void {
  currentAccessToken = token;
}

export function onAuthFailure(handler: AuthFailureHandler): () => void {
  authFailureHandlers.add(handler);
  return () => authFailureHandlers.delete(handler);
}

export function notifyAuthFailure(): void {
  currentAccessToken = null;
  authFailureHandlers.forEach((handler) => {
    try {
      handler();
    } catch (e) {
      console.error("Auth failure handler error:", e);
    }
  });
}

/**
 * Checks for the non-httpOnly session indicator cookie.
 * Allows the client to distinguish unauthenticated initial state (Case A)
 * from an active session that requires token refresh, preventing spurious
 * 401 errors in the developer console.
 */
export function hasSessionCookie(): boolean {
  if (typeof document === "undefined") return true;
  return document.cookie.split(";").some((c) => c.trim().startsWith("has_session=1"));
}

export function setSessionCookie(): void {
  if (typeof document !== "undefined") {
    document.cookie = "has_session=1; path=/; max-age=604800; SameSite=Lax";
  }
}

export function clearSessionCookie(): void {
  if (typeof document !== "undefined") {
    document.cookie = "has_session=; path=/; max-age=0; SameSite=Lax";
  }
}

/**
 * Single-flight token refresh to prevent refresh races across concurrent requests.
 * Uses the HTTP-only refreshToken cookie automatically via credentials: "include".
 * Handles Case A (no session), Case B (valid refresh with rotation),
 * Case C (expired/invalid token), and Case D (concurrent request coalescing).
 */
export async function refreshAccessToken(): Promise<string | null> {
  // Case A: If no session cookie exists, do not fire unnecessary refresh requests
  if (!hasSessionCookie()) {
    setAccessToken(null);
    return null;
  }

  // Case D: If a refresh is already in progress, reuse the existing in-flight promise
  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = (async () => {
    try {
      const res = await fetch("/api/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
      });

      if (!res.ok) {
        // Case C: Invalid, expired or revoked refresh token
        setAccessToken(null);
        clearSessionCookie();
        notifyAuthFailure();
        return null;
      }

      const data = await res.json();
      if (data?.accessToken) {
        setAccessToken(data.accessToken);
        setSessionCookie();
        return data.accessToken;
      }

      setAccessToken(null);
      clearSessionCookie();
      notifyAuthFailure();
      return null;
    } catch (err) {
      setAccessToken(null);
      notifyAuthFailure();
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}
