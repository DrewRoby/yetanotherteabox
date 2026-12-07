// Carry staff-made state from the previous teabox.db into a freshly migrated one (after
// `npm run migrate`): account deactivations (by legacyId), employee sign-in badges (by email),
// and Store settings changed in the app (Colored Tag Mode, photo suggestions). One transaction.
// usage: npm run carry-over -- <old teabox.db> <new teabox.db> [--dry-run]   (plain C:/... paths)
const { DatabaseSync } = require('node:sqlite');
const [oldPath, newPath, flag] = process.argv.slice(2);
const dry = flag === '--dry-run';
if (!oldPath || !newPath) {
  console.error('usage: npm run carry-over -- <old teabox.db> <new teabox.db> [--dry-run]');
  process.exit(1);
}
const d = new DatabaseSync(newPath);
d.exec(`ATTACH DATABASE '${oldPath.replace(/'/g, "''")}' AS o`);
const one = (sql, ...a) => d.prepare(sql).get(...a);
const run = (sql, ...a) => d.prepare(sql).run(...a).changes;

d.exec('BEGIN');
try {
  const out = {};
  // 1. Account deactivations (by Liberty legacyId; all 2,265 have one).
  out.inactiveOld = one('SELECT count(*) n FROM o.Account WHERE isActive = 0').n;
  out.inactiveFromLiberty = one('SELECT count(*) n FROM main.Account WHERE isActive = 0').n;
  out.deactivated = run(`UPDATE main.Account SET isActive = 0
    WHERE isActive = 1 AND legacyId IN (SELECT legacyId FROM o.Account WHERE isActive = 0 AND legacyId IS NOT NULL)`);
  out.inactiveNotFound = one(`SELECT count(*) n FROM o.Account a WHERE a.isActive = 0
    AND NOT EXISTS (SELECT 1 FROM main.Account b WHERE b.legacyId = a.legacyId)`).n;
  out.inactiveNow = one('SELECT count(*) n FROM main.Account WHERE isActive = 0').n;
  // Deactivated accounts that have Liberty activity after the previous backup (2026-11-04).
  out.inactiveWithNewActivity = one(`SELECT count(*) n FROM main.Account a WHERE a.isActive = 0
    AND a.legacyId IN (SELECT legacyId FROM o.Account WHERE isActive = 0)
    AND (a.lastSaleAt > ? OR EXISTS (SELECT 1 FROM main.Item i WHERE i.accountId = a.id AND i.intakeDate > ?))`,
    Date.parse('2026-11-05'), Date.parse('2026-11-05')).n;

  // 2. Sign-in badges, by email.
  out.badges = run(`UPDATE main.User SET
      badgeCodeHash = (SELECT u.badgeCodeHash FROM o.User u WHERE lower(u.email) = lower(main.User.email)),
      badgeIssuedAt = (SELECT u.badgeIssuedAt FROM o.User u WHERE lower(u.email) = lower(main.User.email))
    WHERE lower(email) IN (SELECT lower(email) FROM o.User WHERE badgeCodeHash IS NOT NULL)`);
  out.badgesOld = one('SELECT count(*) n FROM o.User WHERE badgeCodeHash IS NOT NULL').n;

  // 3. Store settings changed in the app (Colored Tag Mode, photo suggestions).
  out.store = run(`UPDATE main.Store SET
      coloredTagMode = (SELECT coloredTagMode FROM o.Store),
      shopperMarkdowns = (SELECT shopperMarkdowns FROM o.Store),
      consignorMarkdowns = (SELECT consignorMarkdowns FROM o.Store),
      visionEnabled = (SELECT visionEnabled FROM o.Store),
      visionModel = (SELECT visionModel FROM o.Store),
      visionMonthlyCapCents = (SELECT visionMonthlyCapCents FROM o.Store),
      visionFieldStyle = (SELECT visionFieldStyle FROM o.Store)`);
  out.storeNow = one(`SELECT name, itemPrefix, itemStartNumber, autoFlipToStore, consignmentDays, coloredTagMode,
      visionEnabled, visionModel, visionMonthlyCapCents, visionFieldStyle FROM main.Store`);

  console.log(out);
  d.exec(dry ? 'ROLLBACK' : 'COMMIT');
  console.log(dry ? 'dry run: rolled back' : 'committed');
} catch (e) {
  d.exec('ROLLBACK');
  throw e;
}
