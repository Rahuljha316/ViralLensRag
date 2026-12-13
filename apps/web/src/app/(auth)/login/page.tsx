import type { ReactNode } from 'react';
import { AuthForm } from '../../../components/auth/AuthForm';

export default function LoginPage(): ReactNode {
  return <AuthForm mode="login" />;
}
