import { useState, type ReactNode } from 'react';

// A <details> section that renders its contents, and so runs their queries, only once opened.
export function LazyDetails({ summary, children }: { summary: string; children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  return (
    <details onToggle={(e) => e.currentTarget.open && setOpened(true)}>
      <summary className="cursor-pointer underline">{summary}</summary>
      {opened && children}
    </details>
  );
}
