import type { ReactNode } from 'react';
import { ChatView } from '../../../components/chat/ChatView';

export default function NewChatPage(): ReactNode {
  return <ChatView conversationId={null} />;
}
