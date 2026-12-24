import type { TopicKey } from './feedbackApi';

// ✅ A feedback message that a 401 logout would throw away (cyber audit,
// 2026-12-24): the logout unmounts ContactFeedbackScreen, so the text is kept
// here until the same account opens the screen again. In memory only: a typed
// message is personal and must not end up in AsyncStorage / a backup.
export interface FeedbackDraft { topic: TopicKey | null; message: string }

let draft: { customerId: number; value: FeedbackDraft } | null = null;

export const feedbackDraft = {
  keep(customerId: number | null, value: FeedbackDraft): void {
    draft = customerId ? { customerId, value } : null;
  },
  /** Given back once, and only to the account that typed it. */
  take(customerId: number | null): FeedbackDraft | null {
    const d = draft;
    draft = null;
    return d && customerId && d.customerId === customerId ? d.value : null;
  },
};
