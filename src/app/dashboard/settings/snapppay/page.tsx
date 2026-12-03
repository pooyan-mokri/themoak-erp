import { auth } from '@/auth';
import { redirect } from 'next/navigation';
import { getSnappPaySettingsForm } from '@/actions/snapppay';
import { SnappPaySettingsForm } from '@/components/settings/snapppay-settings';
import { requireRouteAccess } from '@/lib/access';

export default async function SnappPaySettingsPage() {
  await requireRouteAccess('/dashboard/settings/snapppay');
  const session = await auth();
  if (session?.user?.role !== 'ADMIN') {
    redirect('/dashboard/settings/profile');
  }
  const form = await getSnappPaySettingsForm();
  return <SnappPaySettingsForm initial={form.settings} accounts={form.accounts} />;
}
