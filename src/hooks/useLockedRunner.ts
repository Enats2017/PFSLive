import { useCallback, useRef, useState } from 'react';
import { toastError } from '../../utils/toast';
import { followService } from '../services/followService';
import { nextLockedRunner } from '../utils/trackingGrants';

/**
 * ✅ Private runner whose access ended (cyber audit 05.04): the live map answer
 * lists them in `tracking_locked` (the grant expired, or they changed the
 * password). Ask that password again instead of silently showing nothing.
 * `missing` = private follows never unlocked on this phone (privateFollows.ts).
 * One runner at a time; closed = not asked again on this visit. Never logs.
 *
 * `latestSeq` = the newest live-map request sent: answers to requests from before
 * the new grant still list the runner and must not ask a second time.
 */
export function useLockedRunner(t: (key: string) => string, latestSeq: () => number, onUnlocked: () => void) {
  const [id, setId] = useState<number | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [failure, setFailure] = useState<{ id: number | null; text: string }>({ id: null, text: '' });
  const setError = (text: string) => setFailure({ id, text });   // belongs to this runner only
  const error = failure.id === id ? failure.text : '';
  const answeredUntil = useRef(new Map<number, number>());
  const submitting = useRef(false);
  const sheet = useRef(0);   // a closed sheet disowns its check still in flight
  const unlockedRef = useRef(onUnlocked);
  unlockedRef.current = onUnlocked;

  const offer = useCallback((listed: unknown, seq: number, missing: number[] = []) => {
    setId((current) => {
      // No longer listed (unfollowed, public again): the question goes, unless its check runs.
      if (current !== null && (submitting.current || missing.includes(current)
        || nextLockedRunner(listed, (r) => r !== current) !== null)) return current;
      return nextLockedRunner(listed, (r) => seq <= (answeredUntil.current.get(r) ?? -1))
        ?? nextLockedRunner(missing, (r) => answeredUntil.current.has(r));
    });
  }, []);

  const end = useCallback((runner: number, untilSeq: number) => {
    answeredUntil.current.set(runner, untilSeq);
    sheet.current++;
    submitting.current = false;
    setIsVerifying(false);
    setFailure({ id: null, text: '' });
    setId(null);
  }, []);

  const close = useCallback(() => { if (id !== null) end(id, Infinity); }, [id, end]);

  const submit = useCallback(async (password: string) => {
    if (id === null || submitting.current) return;
    if (!password.trim()) { setError(t('follower:error.passwordRequired')); return; }
    submitting.current = true;
    const mine = sheet.current;
    setIsVerifying(true);
    setError('');
    try {
      const verified = await followService.verifyTrackingPassword(id, password.trim());   // stores the new grant
      if (mine !== sheet.current) return;
      if (!verified) { setError(t('follower:error.wrongPassword')); return; }
      end(id, latestSeq());
      unlockedRef.current();
    } catch (e: any) {
      if (mine !== sheet.current) return;
      const code = e?.message;
      if (code === 'password_not_configured') {
        end(id, Infinity);
        toastError(t('follower:error.passwordNotConfigured'));
        return;
      }
      setError(t(code === 'wrong_password' ? 'follower:error.wrongPassword'
        : code === 'too_many_attempts' ? 'follower:error.tooManyAttempts' : 'follower:error.generic'));
    } finally {
      if (mine === sheet.current) { submitting.current = false; setIsVerifying(false); }
    }
  }, [id, end, latestSeq, t]);

  return { id, isVerifying, error, offer, submit, close };
}
