// Who may call each customer route (@zodu/security createRoutePolicy). The
// first matching rule wins; a route with no rule is refused.
// Permissions: docs/security/permissions-matrix.md.

const { crud } = require('@zodu/security');

// Employees (records, documents, faces) are not served here: they are employee-service's routes.

module.exports = [
  // Regularize requests: any signed-in employee asks for their own fix; approval is scoped in the handler (the employee's
  // reporting manager, or the company Admin; never your own). Before the crud rules below, whose prefix would claim them.
  { method: 'POST', path: '/api/attendance/regularize', authenticated: true },
  { method: 'PUT', path: '/api/attendance/regularize/approve', authenticated: true },

  // Own attendance: any signed-in user; another employee's needs attendance:read (handler).
  { method: 'GET', path: '/api/attendance/my', authenticated: true },
  // Team dashboard (manager / Admin): the Attendance module. Listed before the own-dashboard rule below.
  { method: 'GET', path: '/api/attendance/dashboard/team', perm: 'attendance:read' },
  // Own dashboard: any signed-in user; the handler only ever reads the caller's own employee record.
  // Exact path: a prefix would also open everything under it.
  { method: 'GET', path: /^\/api\/attendance\/dashboard$/, authenticated: true },
  // Self check-in / check-out: any signed-in employee, for themselves only (the handler
  // resolves the employee from the token).
  { method: 'POST', path: /^\/api\/attendance\/check-(in|out)$/, authenticated: true },
  // Face check-in / check-out: self is any signed-in employee, matched against their own face
  // only (employee from the token); the branch kiosk punches others, so it needs attendance:create.
  // Exact paths, listed before the crud rules below whose prefix would otherwise claim them.
  { method: 'POST', path: /^\/api\/attendance\/face\/self$/, authenticated: true },
  { method: 'POST', path: /^\/api\/attendance\/face$/, perm: 'attendance:create' },
  ...crud('/api/attendance', 'attendance'),

  // Leave. Loading the holiday list needs attendance:edit; everything else is for any signed-in
  // employee, and the handlers scope it: your own leave, your reports' requests (decided by their
  // reporting manager, or the company Admin), and nobody decides their own.
  { method: 'POST', path: '/api/leave/holidays/upload', perm: 'attendance:edit' },
  { method: ['GET', 'POST', 'PUT'], path: '/api/leave', authenticated: true },

  // Leave Settings → Leave Types. Anyone signed in may read them (the Apply Leave screen lists them); adding,
  // editing and deleting (which switches a type off) need the Settings module. The company Admin always passes.
  { method: 'GET', path: '/api/leave-types', authenticated: true },
  ...crud('/api/leave-types', 'settings'),

  // Dropdown values (accrual frequencies and the like): read-only, the same for every company; anyone signed in.
  { method: 'GET', path: '/api/parameters', authenticated: true },

  // Settings > Attendance Settings. Anyone signed in may read them (the punch screens show only the methods that
  // are on); saving needs the Settings module. The company Admin always passes.
  { method: 'GET', path: '/api/attendance-settings', authenticated: true },
  ...crud('/api/attendance-settings', 'settings'),

  // Shift Allocation → Shift Templates. Anyone signed in may read them; adding, editing and deleting (which switches
  // a template off) need the Attendance module. The company Admin always passes.
  { method: 'GET', path: '/api/shift-templates', authenticated: true },
  ...crud('/api/shift-templates', 'attendance'),

  // Shift Allocation → Shift Rotation. Same as shift templates: anyone signed in may read; adding, editing and deleting
  // (which switches a rotation off) need the Attendance module. The company Admin always passes.
  { method: 'GET', path: '/api/shift-rotations', authenticated: true },
  ...crud('/api/shift-rotations', 'attendance'),

  // Shift Allocation → Schedule Shifts (the employees x dates grid). Seeing the team's schedule needs attendance:read,
  // assigning shifts needs attendance:edit. The company Admin always passes.
  // My own schedule ("Myself" view): any signed-in user; the handler only reads the caller's own employee record.
  // Exact path, listed before the rule below.
  { method: 'GET', path: /^\/api\/shift-schedule\/my$/, authenticated: true },
  ...crud('/api/shift-schedule', 'attendance'),

  // Leave → Holidays (list, export, add, edit, delete). Anyone signed in may read and export; changes need the
  // Attendance module, like the Excel import above. The company Admin always passes.
  { method: 'GET', path: '/api/holidays', authenticated: true },
  ...crud('/api/holidays', 'attendance'),
];
