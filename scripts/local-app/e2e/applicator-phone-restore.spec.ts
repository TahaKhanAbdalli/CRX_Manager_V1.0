import { expect, test } from '@playwright/test';
import { batchSwitchBefore, forgetBatchSwitch, removeApplicatorPhoneTestRows, restoreLocalAdmin } from './applicator-phone-cleanup';
import { localSql } from './local-db';

// #3296: run after a killed applicator-phone.spec.ts run, on its own:
//   node scripts/local-app/walkthrough.mjs test applicator-phone-restore.spec.ts
// It puts the local admin's role back, sets the local batch switch back to what it was before that run (left as it is
// when no interrupted run recorded one) and removes the test's invented rows. Nothing else is touched. It replaces the saved walkthrough proof record,
// so run applicator-phone.spec.ts again afterwards when a browser proof is needed.
test('restore the local admin and remove the applicator phone test rows', () => {
  const email = process.env.LOCAL_TEST_EMAIL!;
  restoreLocalAdmin(email);
  removeApplicatorPhoneTestRows();
  // Only an interrupted run leaves its earlier value behind; without one the switch is left as it is.
  const before = batchSwitchBefore()
    ?? localSql(`SELECT setting_value FROM public.app_settings WHERE setting_key='field_batch_stock_enabled';`);
  localSql(`UPDATE public.app_settings SET setting_value='${before === 'true' ? 'true' : 'false'}' WHERE setting_key='field_batch_stock_enabled';`);
  forgetBatchSwitch();
  expect(localSql(`SELECT role FROM public.profiles WHERE email = '${email.replaceAll("'", "''")}';`)).toBe('admin');
  // Counts only the invented farms, as the cleanup does; any other local job is left alone.
  expect(localSql(`SELECT count(*) FROM public.customers WHERE farm_name ~ '^Phone Test Farm [0-9A-F]{6} \\(invented\\)$';`)).toBe('0');
  expect(localSql(`SELECT setting_value FROM public.app_settings WHERE setting_key='field_batch_stock_enabled';`)).toBe(before);
});
