import type { ReactNode } from 'react';
import { AppShell } from '../../components/shell/AppShell';

export default function AppLayout({ children }: { children: ReactNode }): ReactNode {
  return <AppShell>{children}</AppShell>;
}
