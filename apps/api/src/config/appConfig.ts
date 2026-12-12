import type { HttpEnv } from './env.js';

/** Settings the Express app needs. Built from the environment, or directly in tests. */
export interface AppConfig {
  /** Secure cookies with the __Host- prefix. True in production. */
  secureCookies: boolean;
  /** Origins allowed to make state-changing requests. */
  appOrigins: readonly string[];
  /** Value for Express `trust proxy`. */
  trustProxy: boolean | number | string;
  sessionTtlHours: number;
  loginRateLimitPer15Min: number;
  signupRateLimitPerHour: number;
}

export function parseTrustProxy(value: string): boolean | number | string {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

export function appConfigFromEnv(env: HttpEnv): AppConfig {
  return {
    secureCookies: env.NODE_ENV === 'production',
    appOrigins: env.APP_ORIGINS,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    sessionTtlHours: env.SESSION_TTL_HOURS,
    loginRateLimitPer15Min: env.LOGIN_RATE_LIMIT_PER_15_MIN,
    signupRateLimitPerHour: env.SIGNUP_RATE_LIMIT_PER_HOUR,
  };
}
