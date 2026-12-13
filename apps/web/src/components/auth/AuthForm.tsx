'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  PASSWORD_MIN_LENGTH,
  authResponseSchema,
  loginRequestSchema,
  signupRequestSchema,
  type LoginRequest,
} from '@app/shared';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { DataUseNotice } from '../DataUseNotice';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { errorMessage, postJson } from '../../lib/api';

/** Login and signup (M1 API), validated client-side with the same shared schemas. */
export function AuthForm({ mode }: { mode: 'login' | 'signup' }): ReactNode {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);
  const schema = mode === 'login' ? loginRequestSchema : signupRequestSchema;
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginRequest>({ resolver: zodResolver(schema) });

  const onSubmit = handleSubmit(async (values) => {
    setServerError(null);
    try {
      const res = await postJson(`/api/auth/${mode}`, authResponseSchema, values);
      queryClient.clear();
      queryClient.setQueryData(['me'], res);
      router.replace(mode === 'signup' ? '/documents' : '/chat');
    } catch (err) {
      setServerError(errorMessage(err));
    }
  });

  const title = mode === 'login' ? 'Sign in' : 'Create an account';
  return (
    <main className="flex min-h-full items-center justify-center p-4">
      <form
        onSubmit={(e) => void onSubmit(e)}
        noValidate
        className="w-full max-w-sm space-y-4 rounded-lg border border-slate-200 bg-white p-6 shadow-sm"
      >
        <h1 className="text-xl font-semibold">{title}</h1>
        <div>
          <label htmlFor="email" className="block text-sm font-medium">
            Email
          </label>
          <input
            id="email"
            type="email"
            autoComplete="email"
            {...register('email')}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
          />
          {errors.email && (
            <p className="mt-1 text-sm text-rose-700">Enter a valid email address.</p>
          )}
        </div>
        <div>
          <label htmlFor="password" className="block text-sm font-medium">
            Password
          </label>
          <input
            id="password"
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            {...register('password')}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
          />
          {errors.password && (
            <p className="mt-1 text-sm text-rose-700">
              {mode === 'signup'
                ? `Use at least ${PASSWORD_MIN_LENGTH} characters.`
                : 'Enter your password.'}
            </p>
          )}
        </div>
        {serverError && (
          <p role="alert" className="text-sm text-rose-700">
            {serverError}
          </p>
        )}
        {mode === 'signup' && <DataUseNotice />}
        <button
          type="submit"
          disabled={isSubmitting}
          className="w-full rounded-md bg-sky-600 py-2 font-medium text-white hover:bg-sky-700 disabled:bg-slate-300"
        >
          {isSubmitting ? 'Please wait…' : title}
        </button>
        <p className="text-center text-sm text-slate-600">
          {mode === 'login' ? (
            <>
              No account?{' '}
              <Link className="text-sky-700 underline" href="/signup">
                Sign up
              </Link>
            </>
          ) : (
            <>
              Have an account?{' '}
              <Link className="text-sky-700 underline" href="/login">
                Sign in
              </Link>
            </>
          )}
        </p>
      </form>
    </main>
  );
}
