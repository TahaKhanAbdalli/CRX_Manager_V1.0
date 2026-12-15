import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const lanePath = process.platform === 'win32' ? root.toLowerCase() : root;
process.env.CRX_LOCAL_APP_PROFILE = 'screen-walk';
process.env.CRX_LOCAL_APP_LANE = createHash('sha256').update(lanePath).digest('hex').slice(0, 8);

const { localSql } = await import('../local-app/e2e/local-db.ts');
for (const file of ['smoke-online-phone-job-completion-version.sql', 'smoke-field-job-authority.sql']) {
  const sql = readFileSync(new URL(file, import.meta.url), 'utf8');
  try {
    // The seller draft draws a non-transactional invoice number only on this disposable database.
    localSql("SET crx.smoke_seller_draft = 'on';\n" + sql);
    throw new Error(`${file} finished without its rollback sentinel.`);
  } catch (error) {
    if (!/^ERROR:\s+SMOKE_PASS_ROLLBACK\s*$/m.test(String(error.stderr ?? ''))) throw error;
    console.log(`${file} passed and rolled back its local fixture.`);
  }
}
