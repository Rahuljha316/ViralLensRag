'use client';

import { providersResponseSchema, type LlmProviderId, type ProvidersResponse } from '@app/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiFetch } from '../lib/api';

/**
 * Third-party processing disclosure (PLAN.md §13, README "Providers and data use"), shown at
 * signup and next to the upload control. It names the providers this deployment is configured
 * with (GET /api/meta/providers): Voyage AI for embeddings, the LLM provider, and the fallback
 * provider only when one is configured. Until that is known (or if it cannot be loaded) it names
 * the possible providers instead, so it is never wrong. Makes no retention or training claims:
 * those depend on the operator's provider accounts and tiers and are documented in the README.
 */

const LLM_SERVICE: Record<LlmProviderId, string> = {
  gemini: 'Google’s Gemini API',
  openai: 'OpenAI’s API',
  anthropic: 'Anthropic’s Claude API',
};
const LLM_SHORT: Record<LlmProviderId, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
};

const LEAD = 'To search and answer questions, text from your documents is sent to Voyage AI';
const TAIL =
  'This includes document passages, your questions and recent conversation. Whole files and passwords are never sent.';

/** The notice for a deployment's providers; `null` while they are unknown. */
export function dataUseNotice(providers: ProvidersResponse | null): string {
  if (!providers) {
    return `${LEAD} (to index it) and to the AI provider this site is configured with (Google’s Gemini API, OpenAI’s API or Anthropic’s Claude API) to generate and check answers. ${TAIL}`;
  }
  const { llm, llmFallback } = providers;
  const fallback = llmFallback
    ? `, and to ${LLM_SHORT[llmFallback]} only if ${LLM_SHORT[llm]} is unavailable`
    : '';
  return `${LEAD} (to index it) and to ${LLM_SERVICE[llm]} (to generate and check answers)${fallback}. ${TAIL}`;
}

export function useProviders(): ProvidersResponse | null {
  const query = useQuery({
    queryKey: ['meta', 'providers'],
    queryFn: ({ signal }) => apiFetch('/api/meta/providers', providersResponseSchema, { signal }),
    staleTime: Infinity,
  });
  return query.data ?? null;
}

export function DataUseNotice({ className = '' }: { className?: string }): ReactNode {
  const providers = useProviders();
  return <p className={`text-xs text-slate-500 ${className}`}>{dataUseNotice(providers)}</p>;
}
