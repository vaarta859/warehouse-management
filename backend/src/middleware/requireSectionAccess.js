/**
 * requireSectionAccess("inward" | "outward")
 *
 * Blocks a user whose Inward / Outward access was switched off in
 * User Management (User.canViewInward / User.canViewOutward).
 * SUPER_ADMIN is never blocked. Runs AFTER authenticate().
 */
export default function requireSectionAccess(section) {
  const field = section === "inward" ? "canViewInward" : "canViewOutward";

  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ message: "Not authenticated" });
    if (req.user.role === "SUPER_ADMIN") return next();

    // Only an explicit `false` blocks - users created before this setting keep their access.
    if (req.user[field] === false) {
      return res.status(403).json({
        message: `You don't have access to ${section}. Please contact your administrator.`,
        code: "SECTION_ACCESS_DENIED",
      });
    }
    next();
  };
}
