// Visible URL evidence only. A DRVO project assignment is not proof of ChatGPT Project membership.
import { classifyUrl, sameConversation } from './policy.js';

export function visibleChatProject(url) {
  const c=classifyUrl(url);
  if(!c.ok || c.targetId!=='chatgpt')return null;
  // Recognize only the explicit project-style prefix; ordinary GPT paths and /c/ paths are unknown.
  // Ignore the human-readable slug: renaming a project must not break a link.
  const m=/^\/g\/(g-p-[a-f0-9]{32})(?:-[^/]+)?\/c\//i.exec(c.path);
  return m?m[1].toLowerCase():null;
}
export function chatProjectRelation(left,right) {
  if(sameConversation(left,right))return 'same-chat';
  const a=visibleChatProject(left),b=visibleChatProject(right);
  if(!a||!b)return 'unknown';
  return a===b?'matching-path':'different-project';
}
export function assertChatProjectPair(left,right) {
  const relation=chatProjectRelation(left,right);
  if(relation==='same-chat')throw new Error('supervisor-conversation-must-differ');
  if(relation==='different-project')throw new Error('supervisor-chat-project-mismatch');
  return relation;
}
export function chatProjectLabel(relation) {
  return ({'same-chat':'Same conversation — choose a different chat','matching-path':'Matching ChatGPT Project paths','different-project':'Different ChatGPT Project paths — move the chat or change the link','unknown':'ChatGPT Project not confirmed by visible URLs'})[relation]||'ChatGPT Project not confirmed by visible URLs';
}
