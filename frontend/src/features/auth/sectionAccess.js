// Which sidebar sections (Inward / Outward) a user may open.
// Set per user by a Super Admin in User Management -> Edit user.
// Only an explicit `false` hides a section, so users saved before this
// setting existed keep their access. Super Admin always sees everything.
export const canSeeSection = (user, section) => {
  if (!user) return false;
  if (user.role === "SUPER_ADMIN") return true;
  if (section === "inward") return user.canViewInward !== false;
  if (section === "outward") return user.canViewOutward !== false;
  return true;
};

// First page the user may land on after login / when a section is blocked.
export const homePathFor = () => "/dashboard";
