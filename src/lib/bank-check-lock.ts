/**
 * A money row that a bank check has confirmed keeps its amount and its account.
 *
 * A bank check that left the ERP balance equal to the bank's (an «اصلاح موجودی»,
 * or a check that found no gap) confirms every row the account held at that
 * moment: together they add up to the bank's figure. Deleting one of those
 * rows afterwards, changing its amount or moving it to another account moves
 * the balance while no money moved at the bank, and the account drifts from
 * the bank again with nothing to show why. (A 50,000,000 expense of Tir 1405
 * was deleted from one account and re-entered on another after the Shahrivar
 * check: the first account read 50,000,000 over its bank from then on.)
 *
 * So such a row is refused those three changes. What was wrong with it is put
 * right with a new row dated today, or by checking the account against the
 * bank again. Its date, category and description can still be edited, and a
 * row entered after the check is free. A check that only recorded a gap
 * (recordBankCheck with a difference) locks nothing: the rows are still being
 * put right. Server only, not a server action.
 */

/** A check within half a unit of the ERP balance found no gap. */
const NO_GAP = 0.5;

type Check = { checkedAt: Date; bankBalance: unknown; erpBalance: unknown };

/** The account's checks from `since` on that left its balance equal to the bank's, newest first. */
async function agreedChecks(tx: any, accountId: string, since: Date): Promise<Check[]> {
  const checks: Check[] = await tx.bankCheck.findMany({
    where: { accountId, checkedAt: { gte: since } },
    orderBy: { checkedAt: 'desc' },
    select: { checkedAt: true, bankBalance: true, erpBalance: true },
  });
  const agreed: Check[] = [];
  for (const check of checks) {
    if (Math.abs(Number(check.bankBalance) - Number(check.erpBalance)) < NO_GAP) {
      agreed.push(check);
      continue;
    }
    // adjustAccountBalance writes the check and its correction at one moment.
    const corrected = await tx.transaction.count({
      where: { accountId, type: 'ADJUSTMENT', createdAt: check.checkedAt },
    });
    if (corrected > 0) agreed.push(check);
  }
  return agreed;
}

/**
 * Why the money rows `ids` may not be deleted, re-priced or moved to another
 * account, in Persian; null when none of them is confirmed by a bank check.
 */
export async function bankCheckLock(tx: any, ids: Array<string | null | undefined>): Promise<string | null> {
  const wanted = ids.filter((id): id is string => !!id);
  if (wanted.length === 0) return null;
  const rows: Array<{ accountId: string | null; createdAt: Date; account: { name: string } | null }> =
    await tx.transaction.findMany({
      where: { id: { in: wanted }, accountId: { not: null } },
      select: { accountId: true, createdAt: true, account: { select: { name: true } } },
    });
  for (const row of rows) {
    const [check] = await agreedChecks(tx, row.accountId as string, row.createdAt);
    if (!check) continue;
    const day = check.checkedAt.toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran' });
    return (
      `این سند پیش از تطبیق بانکی حساب «${row.account?.name ?? ''}» در ${day} ثبت شده و موجودی آن حساب با بانک یکی شده است؛ ` +
      'حذف، تغییر مبلغ یا جابه‌جایی آن موجودی را بدون حرکت بانکی عوض می‌کند. ' +
      'برای اصلاح، سند تازه‌ای با تاریخ امروز ثبت کنید یا حساب را دوباره با بانک تطبیق دهید.'
    );
  }
  return null;
}
