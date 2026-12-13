import type { ReactNode } from 'react';
import { ChatView } from '../../../../components/chat/ChatView';

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<ReactNode> {
  const { id } = await params;
  // Keyed by id: switching conversations starts from a clean state.
  return <ChatView key={id} conversationId={id} />;
}
