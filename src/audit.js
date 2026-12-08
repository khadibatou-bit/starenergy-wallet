// Journal d'audit : qui a fait quoi, quand, depuis où. Impossible à modifier ou à effacer (déclencheurs SQL).
export function audit(ctx, { actorId = null, action, target = null, ip = null, details = null }) {
  ctx.db
    .prepare('INSERT INTO audit_log (at, actor_id, action, target, ip, details) VALUES (?,?,?,?,?,?)')
    .run(ctx.now(), actorId, action, target, ip, details ? JSON.stringify(details) : null);
}
