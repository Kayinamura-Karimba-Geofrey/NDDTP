import toast from 'react-hot-toast';
import { ENABLE_MOCK_API } from '@/constants/app';
import { NotificationSubNav } from '../components/NotificationSubNav';
import { PageHeader } from '@/components/shared/PageHeader';
import { Button, Card, CardContent, Input } from '@/components/ui';
import {
  useGetNotificationPreferencesQuery,
  useUpdateNotificationPreferencesMutation,
} from '../api/notification.api';

export function NotificationPreferencesPage() {
  const { data: prefs, isError } = useGetNotificationPreferencesQuery();
  const [save, { isLoading }] = useUpdateNotificationPreferencesMutation();
  return (
    <div>
      <PageHeader
        breadcrumbs={[
          { label: 'Notifications', path: '/notifications/dashboard' },
          { label: 'Preferences' },
        ]}
        title="Notification preferences"
        description="In-app messages are available now. External channels and quiet hours are saved for future delivery support."
      />
      <NotificationSubNav />
      {isError && <p role="alert">Could not load preferences.</p>}
      {prefs && (
        <Card>
          <CardContent className="pt-6">
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                try {
                  await save({
                    emailEnabled: form.has('email'),
                    smsEnabled: form.has('sms'),
                    pushEnabled: form.has('push'),
                    inAppEnabled: form.has('inApp'),
                    emergencyOverride: form.has('emergencyOverride'),
                    quietHoursStart: form.get('start'),
                    quietHoursEnd: form.get('end'),
                    preferredLanguage: form.get('language'),
                  }).unwrap();
                  toast.success('Preferences saved');
                } catch {
                  toast.error('Could not save preferences');
                }
              }}
            >
              <fieldset
                disabled={ENABLE_MOCK_API || isLoading}
                className="grid gap-4 sm:grid-cols-2"
              >
                {(['email', 'sms', 'push', 'inApp', 'emergencyOverride'] as const).map((key, i) => (
                  <label key={key}>
                    <input type="checkbox" name={key} defaultChecked={prefs[key]} />{' '}
                    {['Email', 'SMS', 'Push', 'In-app', 'Emergency override'][i]}
                  </label>
                ))}
                <Input
                  label="Quiet hours start"
                  type="time"
                  name="start"
                  required
                  defaultValue={prefs.quietHoursStart}
                />
                <Input
                  label="Quiet hours end"
                  type="time"
                  name="end"
                  required
                  defaultValue={prefs.quietHoursEnd}
                />
                <Input
                  label="Preferred language"
                  name="language"
                  maxLength={60}
                  required
                  defaultValue={prefs.language}
                />
                <Button type="submit">
                  {ENABLE_MOCK_API ? 'Demo preferences are read-only' : 'Save preferences'}
                </Button>
              </fieldset>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
