import { getSnappPayOverview, getSnappPayVatReport } from '@/actions/snapppay';
import { SnappPaySettlementPage } from '@/components/accounting/snapppay-settlement';
import { getCurrentRole, hasPermission, requireRouteAccess } from '@/lib/access';

/** What Snapp Pay owes, its monthly deposits, and the VAT of its sales for سامانه مودیان. */
export default async function SnappPayPage({ searchParams }: { searchParams?: Promise<{ month?: string }> }) {
  await requireRouteAccess('/dashboard/accounting');
  const params = (await searchParams) ?? {};
  const [overview, vat, canRecord, role] = await Promise.all([
    getSnappPayOverview(),
    getSnappPayVatReport(params.month),
    hasPermission('finance.manage'),
    getCurrentRole(),
  ]);
  return <SnappPaySettlementPage overview={overview} vat={vat} canRecord={canRecord} isAdmin={role === 'ADMIN'} />;
}
