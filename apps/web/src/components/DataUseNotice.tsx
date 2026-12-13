import type { ReactNode } from 'react';

/**
 * Third-party processing disclosure (PLAN.md §13, README "Providers and data use"), shown at
 * signup and next to the upload control. Makes no retention or training claims: those depend on
 * the operator's provider accounts and tiers and are documented in the README.
 */
export const DATA_USE_NOTICE =
  'To search and answer questions, text from your documents is sent to Voyage AI (to index it) and to Google’s Gemini API (to generate and check answers), and to OpenAI only if Gemini is unavailable and the operator has configured it. This includes document passages, your questions and recent conversation. Whole files and passwords are never sent.';

export function DataUseNotice({ className = '' }: { className?: string }): ReactNode {
  return <p className={`text-xs text-slate-500 ${className}`}>{DATA_USE_NOTICE}</p>;
}
