import { RegularisationCenter } from '@/components/portal/RegularisationCenter';

export const dynamic = 'force-dynamic';

/** Employee: attendance regularisation (the layout already checked the login and the linked employee). */
export default function RegularisationPage() {
  return <RegularisationCenter />;
}
