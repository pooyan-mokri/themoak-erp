import { getMoadianOverview } from '@/actions/moadian';
import { MoadianPage } from '@/components/accounting/moadian-invoices';
import { hasPermission, requireRouteAccess } from '@/lib/access';

/** Snapp Pay sales and their invoices in سامانه مودیان: send, check, cancel. */
export default async function MoadianInvoicesPage() {
  await requireRouteAccess('/dashboard/accounting');
  const [overview, canSend] = await Promise.all([getMoadianOverview(), hasPermission('finance.manage')]);
  return <MoadianPage overview={overview} canSend={canSend} />;
}
