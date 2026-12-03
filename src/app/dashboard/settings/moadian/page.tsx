import { auth } from '@/auth';
import { redirect } from 'next/navigation';
import { getMoadianSettingsForm } from '@/actions/moadian';
import { MoadianSettingsForm } from '@/components/settings/moadian-settings';
import { requireRouteAccess } from '@/lib/access';

export default async function MoadianSettingsPage() {
  await requireRouteAccess('/dashboard/settings/moadian');
  const session = await auth();
  if (session?.user?.role !== 'ADMIN') {
    redirect('/dashboard/settings/profile');
  }
  const form = await getMoadianSettingsForm();
  return <MoadianSettingsForm initial={form.settings} certificate={form.certificate} />;
}
