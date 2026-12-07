import { Navigate, useLocation } from "react-router-dom";

import { useAuth } from "../context/AuthContext.jsx";
import { evaluateProtectedRoute } from "../utils/routeHelpers.js";
import AuthLoadingScreen from "./AuthLoadingScreen.jsx";

export default function ProtectedRoute({ children }) {
  const { loading, isAuthenticated } = useAuth();
  const location = useLocation();

  const decision = evaluateProtectedRoute({ loading, isAuthenticated, location });

  if (decision.action === "loading") {
    return <AuthLoadingScreen />;
  }

  if (decision.action === "redirect") {
    return <Navigate to={decision.to} replace state={decision.state} />;
  }

  return children;
}
