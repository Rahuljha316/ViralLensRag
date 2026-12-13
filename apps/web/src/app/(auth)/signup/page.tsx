import type { ReactNode } from 'react';
import { AuthForm } from '../../../components/auth/AuthForm';

export default function SignupPage(): ReactNode {
  return <AuthForm mode="signup" />;
}
