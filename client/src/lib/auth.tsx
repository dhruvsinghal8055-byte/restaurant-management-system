import { createContext, useContext, useState, useEffect, useCallback } from "react";
import { apiRequest, authenticatedFetch, queryClient } from "./queryClient";
import {
  getAccessToken,
  setAccessToken as setStoreAccessToken,
  refreshAccessToken,
  onAuthFailure,
  hasSessionCookie,
  setSessionCookie,
  clearSessionCookie,
} from "./auth-token";

interface PaymentMethodsConfig {
  cash: boolean;
  counter: boolean;
  card: boolean;
  stripe: boolean;
  paypal: boolean;
}

interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  restaurantId?: string;
  restaurantName?: string;
  currency?: string;
  isSuperAdmin: boolean;
  permissions: string[];
  features: Record<string, boolean>;
  paymentMethods: PaymentMethodsConfig;
}

interface AuthContextType {
  user: User | null;
  accessToken: string | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshToken: () => Promise<boolean>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessTokenState] = useState<string | null>(getAccessToken());
  const [isLoading, setIsLoading] = useState(true);

  // Sync token state and store
  const updateAccessToken = useCallback((token: string | null) => {
    setStoreAccessToken(token);
    setAccessTokenState(token);
  }, []);

  const refreshToken = useCallback(async (): Promise<boolean> => {
    const token = await refreshAccessToken();
    if (token) {
      updateAccessToken(token);
      return true;
    }
    return false;
  }, [updateAccessToken]);

  const fetchUser = useCallback(async (token: string) => {
    try {
      const res = await fetch("/api/auth/me", {
        headers: { Authorization: `Bearer ${token}` },
        credentials: "include",
      });
      if (res.ok) {
        const data = await res.json();
        const defaultPaymentMethods = { cash: false, counter: false, card: false, stripe: false, paypal: false };
        setUser({
          id: data.id,
          email: data.email,
          firstName: data.firstName || "",
          lastName: data.lastName || "",
          role: data.currentRestaurant?.roleName || "",
          restaurantId: data.currentRestaurant?.restaurantId,
          restaurantName: data.currentRestaurant?.restaurantName || data.currentRestaurant?.name || "",
          currency: data.currentRestaurant?.currency || "INR",
          isSuperAdmin: data.isSuperAdmin || false,
          permissions: data.currentRestaurant?.permissions || [],
          features: data.currentRestaurant?.features || {},
          paymentMethods: data.currentRestaurant?.paymentMethods || defaultPaymentMethods,
        });
      } else {
        setUser(null);
        updateAccessToken(null);
      }
    } catch {
      setUser(null);
      updateAccessToken(null);
    }
  }, [updateAccessToken]);

  // Subscribe to auth failures across queries and fetches
  useEffect(() => {
    const unsubscribe = onAuthFailure(() => {
      setUser(null);
      setAccessTokenState(null);
      queryClient.clear();
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const init = async () => {
      // Case A: If no session indicator exists, immediately finish loading as unauthenticated
      if (!hasSessionCookie()) {
        setIsLoading(false);
        return;
      }

      try {
        const token = await refreshAccessToken();
        if (token) {
          updateAccessToken(token);
          await fetchUser(token);
        }
      } catch {
        // No valid session on initial load
      }
      setIsLoading(false);
    };
    init();
  }, [fetchUser, updateAccessToken]);

  const login = async (email: string, password: string) => {
    const res = await apiRequest("POST", "/api/auth/login", { email, password });
    if (!res.ok) {
      const error = await res.json();
      throw new Error(error.message || "Login failed");
    }

    const data = await res.json();
    setSessionCookie();
    updateAccessToken(data.accessToken);

    const defaultPaymentMethods = { cash: false, counter: false, card: false, stripe: false, paypal: false };
    const userObj: User = {
      id: data.user.id,
      email: data.user.email,
      firstName: data.user.firstName || "",
      lastName: data.user.lastName || "",
      role: data.user.roleName || "",
      restaurantId: data.user.restaurantId || null,
      restaurantName: data.user.restaurantName || data.user.restaurant?.name || "",
      isSuperAdmin: data.user.isSuperAdmin || false,
      permissions: data.user.permissions || [],
      features: data.user.features || {},
      paymentMethods: data.user.paymentMethods || defaultPaymentMethods,
    };

    setUser(userObj);
  };

  const refreshUser = useCallback(async () => {
    const token = getAccessToken() || accessToken;
    if (token) {
      await fetchUser(token);
    }
  }, [accessToken, fetchUser]);

  const logout = async () => {
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
      });
    } catch {
      // ignore logout errors
    }
    clearSessionCookie();
    updateAccessToken(null);
    setUser(null);
    queryClient.clear();
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        accessToken,
        isLoading,
        isAuthenticated: !!user,
        login,
        logout,
        refreshToken,
        refreshUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

export function useAuthenticatedFetch() {
  return useCallback(async (url: string, options: RequestInit = {}) => {
    return authenticatedFetch(url, options);
  }, []);
}
