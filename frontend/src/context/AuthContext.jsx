import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { getCurrentUser, loginUser, registerUser } from "../api/auth.js";
import { setUnauthorizedHandler } from "../api/client.js";
import {
  clearStoredToken,
  getStoredToken,
  setStoredToken,
} from "../utils/tokenStorage.js";
import {
  deriveAuthFlags,
  handleUnauthorizedSession,
  hydrateAuthSession,
  performLogin,
} from "./authController.js";

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(() => getStoredToken());
  const [loading, setLoading] = useState(() => Boolean(getStoredToken()));
  const sessionEpochRef = useRef(0);
  const navigate = useNavigate();
  const location = useLocation();
  const locationRef = useRef(location);
  locationRef.current = location;

  const resetAuthState = useCallback(() => {
    sessionEpochRef.current += 1;
    clearStoredToken();
    setToken(null);
    setUser(null);
  }, []);

  useEffect(() => {
    const unsubscribe = setUnauthorizedHandler(() => {
      handleUnauthorizedSession({
        location: locationRef.current,
        resetAuthState,
        navigate,
      });
    });
    return unsubscribe;
  }, [resetAuthState, navigate]);

  useEffect(() => {
    let active = true;
    const hydrationEpoch = sessionEpochRef.current;
    const isCurrentSession = () => active && sessionEpochRef.current === hydrationEpoch;

    setLoading(Boolean(getStoredToken()));
    hydrateAuthSession({
      readToken: getStoredToken,
      clearToken: clearStoredToken,
      fetchCurrentUser: getCurrentUser,
      isCurrentSession,
      onAuthenticated: (currentUser, activeToken) => {
        setToken(activeToken);
        setUser(currentUser);
      },
      onUnauthenticated: () => {
        setToken(null);
        setUser(null);
      },
      onComplete: () => {
        if (active) {
          setLoading(false);
        }
      },
    });

    return () => {
      active = false;
    };
  }, []);

  const login = useCallback(
    async (email, password) => {
      sessionEpochRef.current += 1;
      const loginEpoch = sessionEpochRef.current;

      return performLogin({
        email,
        password,
        authenticate: loginUser,
        saveToken: setStoredToken,
        fetchCurrentUser: getCurrentUser,
        isCurrentSession: () => sessionEpochRef.current === loginEpoch,
        onAuthenticated: (currentUser, accessToken) => {
          setToken(accessToken);
          setUser(currentUser);
        },
        onReset: resetAuthState,
      });
    },
    [resetAuthState]
  );

  const register = useCallback(async (email, password, fullName = null) => {
    return registerUser({ email, password, full_name: fullName });
  }, []);

  const logout = useCallback(() => {
    resetAuthState();
  }, [resetAuthState]);

  const { isAuthenticated, isAdmin } = deriveAuthFlags(user, token);

  const value = useMemo(
    () => ({
      user,
      token,
      loading,
      isAuthenticated,
      isAdmin,
      login,
      register,
      logout,
    }),
    [user, token, loading, isAuthenticated, isAdmin, login, register, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider.");
  }
  return context;
}
