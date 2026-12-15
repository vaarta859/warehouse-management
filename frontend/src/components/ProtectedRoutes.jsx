import { Navigate } from "react-router-dom";
import { canSeeSection } from "../features/auth/sectionAccess";

// `roles` (optional): only these roles may open the page. Anyone else is
// sent to the page every role can use - the outward list (or the dashboard
// when that user's Outward access is switched off).
// `section` (optional): "inward" | "outward" - the page is blocked for users
// whose access to that section was switched off in User Management.
export default function ProtectedRoute({ children, roles, section }) {
  const token = localStorage.getItem("token");

  if (!token) {
    return <Navigate to="/" replace />;
  }

  let user = null;
  try {
    user = JSON.parse(localStorage.getItem("user"));
  } catch {
    user = null;
  }

  if (section && !canSeeSection(user, section)) {
    return <Navigate to="/dashboard" replace />;
  }

  if (roles) {
    if (!roles.includes(user?.role)) {
      return <Navigate to={canSeeSection(user, "outward") ? "/outward" : "/dashboard"} replace />;
    }
  }

  return children;
}
