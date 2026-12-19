import { useState } from 'react';
import { Button, Card, CardContent, Input } from '@/components/ui';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';
import type { Resource } from './catalog';
import toast from 'react-hot-toast';

import { label, profileFields } from './catalog';
function Picker({ multiple }: { multiple: boolean }) {
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Record<string, string>>({});
  const { currentData, isFetching, isError } = useLiveListQuery({
    service: multiple ? 'user' : 'personnel',
    path: (multiple ? 'users' : 'personnel') + '?limit=25&search=' + encodeURIComponent(search),
  });
  return (
    <fieldset className="space-y-2 sm:col-span-2">
      <legend className="font-medium">{multiple ? 'Recipients' : 'Personnel record'}</legend>
      <Input
        aria-label="Find by name or number"
        placeholder="Find by name or number"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {isError && <p role="alert">Directory unavailable</p>}
      <div className="flex flex-wrap gap-2">
        {Object.entries(selected).map(([id, name]) => (
          <button
            key={id}
            type="button"
            className="rounded-full bg-primary/10 px-3 py-1"
            onClick={() =>
              setSelected(
                Object.fromEntries(Object.entries(selected).filter(([key]) => id !== key)),
              )
            }
          >
            {name} ×
          </button>
        ))}
      </div>
      <div className="max-h-40 overflow-auto">
        {isFetching
          ? 'Searching…'
          : currentData?.data.map((row) => {
              const name = [row.firstName, row.lastName, row.employeeNumber].join(' ');
              return (
                <button
                  type="button"
                  className="block w-full p-2 text-left hover:bg-muted"
                  key={row.id}
                  disabled={!!selected[row.id]}
                  onClick={() => setSelected({ ...(multiple ? selected : {}), [row.id]: name })}
                >
                  {name}
                </button>
              );
            })}
      </div>
      {Object.keys(selected).map((id) => (
        <input key={id} type="hidden" name={multiple ? 'recipientIds' : 'personnelId'} value={id} />
      ))}
    </fieldset>
  );
}
export function RecordForm({
  resource,
  initial,
  onSaved,
  cancel,
}: {
  resource: Resource;
  initial?: Row;
  onSaved: () => void;
  cancel: () => void;
}) {
  const [save, { isLoading }] = useSaveLiveRecordMutation();
  const [error, setError] = useState('');
  const profile = resource.endpoint === 'personnel';
  const fields = profile ? profileFields : (resource.write ?? []);
  const announcement = resource.endpoint === 'announcements';
  const broadcast = resource.endpoint === 'broadcasts';
  const [confirm, setConfirm] = useState(false);
  return (
    <Card>
      <CardContent className="pt-6">
        <form
          className="grid gap-4 sm:grid-cols-2"
          onChange={() => setConfirm(false)}
          onSubmit={async (e) => {
            e.preventDefault();
            setError('');
            const form = new FormData(e.currentTarget);
            const body: Record<string, unknown> = Object.fromEntries(
              [...form].map(([key, value]) => [key, String(value).trim()]),
            );
            if (fields.includes('personnelId') && !body.personnelId)
              return setError('Select a personnel record.');
            if (broadcast) {
              const ids = form.getAll('recipientIds');
              if (!ids.length || ids.length > 250)
                return setError('Select between 1 and 250 recipients.');
              body.recipientIds = ids;
            }
            if (announcement) body.audience = 'ALL';
            if ((broadcast || announcement) && !confirm) {
              setConfirm(true);
              return;
            }
            if (resource.service !== 'personnel' && resource.service !== 'notification') return;
            try {
              const saved = await save({
                service: resource.service,
                path: resource.endpoint + (initial ? '/' + encodeURIComponent(initial.id) : ''),
                method: initial ? 'PUT' : 'POST',
                body,
              }).unwrap();
              toast.success(
                broadcast
                  ? 'Delivered to ' + String(saved?.recipients ?? 0) + ' inboxes'
                  : announcement
                    ? 'Announcement published'
                    : 'Record saved',
              );
              onSaved();
            } catch (err) {
              const status = (err as { status?: number }).status;
              setError(
                status === 409
                  ? 'That service or employee number already exists.'
                  : status === 403
                    ? 'You do not have permission to save this record.'
                    : 'Could not save. Check the entries and try again.',
              );
            }
          }}
        >
          {fields.map((key) => {
            if (key === 'recipientIds' || key === 'personnelId')
              return <Picker key={key} multiple={key === 'recipientIds'} />;
            if (key === 'serviceStatus')
              return (
                <label key={key}>
                  Service status
                  <select
                    className="block w-full rounded border bg-background p-2"
                    name={key}
                    defaultValue={String(initial?.[key] ?? 'ACTIVE')}
                  >
                    {[
                      'ACTIVE',
                      'ON_LEAVE',
                      'IN_TRAINING',
                      'SUSPENDED',
                      'RETIRED',
                      'SEPARATED',
                      'PENDING',
                    ].map((status) => (
                      <option key={status}>{status}</option>
                    ))}
                  </select>
                </label>
              );
            if (key === 'body')
              return (
                <label key={key} className="sm:col-span-2">
                  Message
                  <textarea
                    className="block w-full rounded border bg-background p-2"
                    name="body"
                    rows={4}
                    required
                    maxLength={4000}
                  />
                </label>
              );
            const date = /Date$|^date$|^dateOfBirth$|^uploadedAt$/.test(key);
            return (
              <Input
                key={key}
                name={key}
                label={label(key)}
                type={date ? 'date' : key === 'email' ? 'email' : 'text'}
                required={!profile || fields.indexOf(key) < 4}
                maxLength={200}
                defaultValue={String(initial?.[key] ?? '')}
              />
            );
          })}
          {error && (
            <p role="alert" className="text-destructive sm:col-span-2">
              {error}
            </p>
          )}
          {confirm && (
            <p className="sm:col-span-2" role="status">
              {announcement
                ? 'Publish immediately to everyone?'
                : 'Send this message to all selected recipients?'}
            </p>
          )}
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" isLoading={isLoading}>
              {confirm ? 'Confirm and send' : announcement || broadcast ? 'Review' : 'Save'}
            </Button>
            <Button type="button" variant="outline" disabled={isLoading} onClick={cancel}>
              Cancel
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
