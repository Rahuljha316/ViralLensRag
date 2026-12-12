import { z } from 'zod';

/** Matches the `users.email` CHECK (3..254) after trimming. Case is handled by citext. */
export const emailSchema = z.string().trim().min(3).max(254).pipe(z.email());

/**
 * Passwords: at least 8 characters (NIST SP 800-63B minimum), at most 128 so a request cannot
 * make the server hash an arbitrarily large input. No composition rules.
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const passwordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

export const signupRequestSchema = z.strictObject({
  email: emailSchema,
  password: passwordSchema,
});

/** Login accepts any non-empty password up to the maximum, so policy changes never lock users out. */
export const loginRequestSchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

export const publicUserSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  createdAt: z.string(),
});

export const authResponseSchema = z.object({ user: publicUserSchema });

export type SignupRequest = z.infer<typeof signupRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type PublicUser = z.infer<typeof publicUserSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;
