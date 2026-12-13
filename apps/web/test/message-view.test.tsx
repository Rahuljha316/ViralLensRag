// M5: rendering answers by outcome, with traceable citations, and without unsafe Markdown.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AssistantMessageView } from '../src/components/chat/MessageView';
import { citation, message } from './fixtures';

describe('citations', () => {
  it('markers link to sources showing document title, version, pages and the quoted text', () => {
    const m = message({
      content: 'Refunds take 30 days [1]. Gift cards are excluded. [2]',
      citations: [
        citation(1),
        citation(2, {
          documentTitle: 'Refund Policy',
          versionNo: 3,
          pageStart: 7,
          pageEnd: 8,
          quotedText: 'Gift cards are not refundable.',
        }),
      ],
    });
    render(<AssistantMessageView message={m} />);

    const marker = screen.getByRole('link', { name: /^Source 2:/ });
    expect(marker.textContent).toBe('[2]');
    expect(marker.getAttribute('aria-label')).toBe(
      'Source 2: Refund Policy · version 3 · pages 7–8',
    );
    const target = marker.getAttribute('href')?.slice(1) ?? '';
    const source = document.getElementById(target);
    expect(source).not.toBeNull();
    const s = within(source as HTMLElement);
    expect(s.getByText('Refund Policy')).toBeTruthy();
    expect(s.getByText('version 3')).toBeTruthy();
    expect(s.getByText('pages 7–8')).toBeTruthy();
    expect(s.getByText('Gift cards are not refundable.')).toBeTruthy();

    const sources = screen.getByRole('region', { name: 'Sources' });
    expect(within(sources).getByText('page 4')).toBeTruthy();
    expect(within(sources).getAllByRole('listitem')).toHaveLength(2);
  });

  it('only markers for real citations become links', () => {
    render(<AssistantMessageView message={message({ content: 'See [1] and [7]. Code `[1]`.' })} />);
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText(/and \[7\]/)).toBeTruthy();
  });
});

describe('outcomes', () => {
  it('partial: labelled, missing items listed, removal notice shown', () => {
    render(
      <AssistantMessageView
        message={message({
          outcome: 'partial',
          missingInfo: ['refunds for gift cards'],
          removedClaimsCount: 2,
        })}
      />,
    );
    expect(screen.getByText('Partial answer')).toBeTruthy();
    expect(screen.getByText('Not found in your documents:')).toBeTruthy();
    expect(screen.getByText('refunds for gift cards')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toBe(
      '2 statements were removed because automated support checking could not confirm them against your documents.',
    );
  });

  it('conflict: labelled as a disagreement with both sources', () => {
    render(
      <AssistantMessageView
        message={message({
          outcome: 'conflict',
          content: 'The handbook says 30 days [1]; the policy says 45 days. [2]',
          citations: [citation(1), citation(2, { documentTitle: 'Refund Policy' })],
        })}
      />,
    );
    expect(screen.getByText('Your documents disagree')).toBeTruthy();
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('not found: the message and a note when a draft was discarded, no sources', () => {
    render(
      <AssistantMessageView
        message={message({
          outcome: 'not_found',
          content: "I couldn't find this in your documents.",
          citations: [],
          removedClaimsCount: 1,
        })}
      />,
    );
    expect(screen.getByText("I couldn't find this in your documents.")).toBeTruthy();
    expect(screen.getByText(/draft answer was discarded/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Sources' })).toBeNull();
  });

  it('error and redacted messages', () => {
    const { unmount } = render(
      <AssistantMessageView
        message={message({
          outcome: 'error',
          content: 'Sorry, no reliable answer.',
          citations: [],
        })}
      />,
    );
    expect(screen.getByText('Sorry, no reliable answer.')).toBeTruthy();
    unmount();
    render(
      <AssistantMessageView
        message={message({
          outcome: 'redacted',
          redactionReason: 'source_deleted',
          content: "This answer cited 'Handbook', which has since been deleted.",
          citations: [],
        })}
      />,
    );
    expect(screen.getByText('Source deleted')).toBeTruthy();
  });
});

describe('answer text is inert', () => {
  it('renders no raw HTML, no clickable links and no images from the answer', () => {
    const { container } = render(
      <AssistantMessageView
        message={message({
          content:
            'Visit [the portal](https://evil.example/steal) or https://evil.example. <img src=x onerror="alert(1)"> <script>alert(1)</script> ![pic](https://evil.example/p.png) Refunds take 30 days. [1]',
        })}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    // Raw HTML is dropped entirely, not even shown as text.
    expect(container.textContent).not.toMatch(/onerror|<script|<img/);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs.every((h) => h?.startsWith('#source-'))).toBe(true);
    expect(screen.getByText('the portal')).toBeTruthy();
  });
});
