import { Navigate, useLocation } from "react-router-dom";

import { useAuth } from "../context/AuthContext.jsx";
import { evaluateGuestRoute } from "../utils/routeHelpers.js";
import AuthLoadingScreen from "./AuthLoadingScreen.jsx";

export default function GuestRoute({ children }) {
  const { loading, isAuthenticated } = useAuth();
  const location = useLocation();

  const decision = evaluateGuestRoute({
    loading,
    isAuthenticated,
    from: location.state?.from,
  });

  if (decision.action === "loading") {
    return <AuthLoadingScreen />;
  }

  if (decision.action === "redirect") {
    return <Navigate to={decision.to} replace />;
  }

  return children;
}
