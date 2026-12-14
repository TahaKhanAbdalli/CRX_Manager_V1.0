import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import BelowCostApprovalModal from '../components/ui/BelowCostApprovalModal';
import { useToast } from '../components/ui/Toast';
import {
  BelowCostApprovalHandledError,
  parseBelowCostApprovalError,
  reasonBoundToShownList,
  type BelowCostApprovalRunner,
  type BelowCostApprovalOptions,
  type BelowCostApprovalDetail,
} from '../lib/belowCostApproval';

interface ContextValue {
  runWithBelowCostApproval: BelowCostApprovalRunner;
}

const BelowCostApprovalContext = createContext<ContextValue>({
  runWithBelowCostApproval: async (attempt) => attempt(null, null),
});

/** Final Sol HIGH 4/6: a save whose screen has left (another invoice or visit) shows and retries nothing. */
function assertStillCurrent(options?: BelowCostApprovalOptions) {
  if (options?.signal?.aborted || options?.isCurrent?.() === false) throw new BelowCostApprovalHandledError();
}

type Toast = ReturnType<typeof useToast>['toast'];

/** The two refusals no reason can clear (an admin is needed, or the database wiring is missing): say so and stop. */
function refuseWithoutPrompt(
  parsed: NonNullable<ReturnType<typeof parseBelowCostApprovalError>>,
  product: string,
  toast: Toast,
  options?: BelowCostApprovalOptions,
) {
  if (parsed.kind === 'admin') {
    options?.onAdminRequired?.(parsed.detail);
    toast('error', `Below-cost price requires an admin. Ask an active admin to complete this save for ${product}.`);
    throw new BelowCostApprovalHandledError();
  }
  if (parsed.kind === 'context') {
    const operation = parsed.detail?.operation || 'unknown operation';
    toast('error', `Below-cost approval could not be started for ${product}. Database wiring is missing for ${operation}.`);
    throw new BelowCostApprovalHandledError();
  }
}

export function BelowCostApprovalProvider({ children }: { children: ReactNode }) {
  const { toast } = useToast();
  const [detail, setDetail] = useState<BelowCostApprovalDetail | null>(null);
  const [initialReason, setInitialReason] = useState('');
  const [open, setOpen] = useState(false);
  // Each prompt is its own dialog instance, so a reason typed for one save never carries into the next save's prompt.
  const [promptId, setPromptId] = useState(0);
  const resolverRef = useRef<((reason: string | null) => void) | null>(null);

  const requestReason = useCallback((nextDetail: BelowCostApprovalDetail | null, prefill = '', signal?: AbortSignal) => {
    resolverRef.current?.(null);
    setDetail(nextDetail);
    setInitialReason(prefill);
    setPromptId((id) => id + 1);
    setOpen(true);
    return new Promise<string | null>((resolve) => {
      const settle = (reason: string | null) => {
        signal?.removeEventListener('abort', cancel);
        resolve(reason);
      };
      const cancel = () => {
        if (resolverRef.current !== settle) return;
        resolverRef.current = null;
        setOpen(false);
        settle(null);
      };
      resolverRef.current = settle;
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  }, []);

  const finishPrompt = useCallback((reason: string | null) => {
    setOpen(false);
    resolverRef.current?.(reason);
    resolverRef.current = null;
  }, []);

  const runWithBelowCostApproval = useCallback(async <T,>(
    attempt: (reason: string | null, detail: BelowCostApprovalDetail | null) => PromiseLike<T>,
    options?: BelowCostApprovalOptions,
  ): Promise<T> => {
    let reason: string | null = null;
    let detail: BelowCostApprovalDetail | null = null;
    // Loops only while an admin approves each new list: a retry whose list changed since the prompt
    // is refused with the new list (#2617, "refuse if changed"), and that list is shown again.
    for (;;) {
      let result: T;
      try {
        result = await attempt(reason, detail);
      } catch (error: unknown) {
        if (!parseBelowCostApprovalError(error)) throw error;
        result = { error } as T;
      }

      const responseError = result && typeof result === 'object' && 'error' in result
        ? (result as { error?: unknown }).error
        : null;
      const parsed = parseBelowCostApprovalError(responseError);
      if (!parsed) return result;
      // A late answer for a screen that has left neither toasts nor takes over the prompt of the one on screen.
      assertStillCurrent(options);

      const product = parsed.detail?.product_name || 'this product';
      refuseWithoutPrompt(parsed, product, toast, options);
      if (reason) {
        // Only a different fingerprint means the list changed; the same one (or none) would just ask again forever.
        if (!parsed.detail?.shown || parsed.detail.shown === detail?.shown) {
          toast('error', `The below-cost approval was not accepted for ${product}. Nothing was saved.`);
          throw new BelowCostApprovalHandledError();
        }
        toast('warning', 'Prices, costs or quantities changed since you approved. Nothing was saved. Review the new list.');
      }
      const typed = await requestReason(parsed.detail, options?.initialReason?.(parsed.detail) ?? '', options?.signal);
      if (!typed) throw new BelowCostApprovalHandledError();
      // An approval confirmed after its save's screen left never retries that save.
      assertStillCurrent(options);
      detail = parsed.detail;
      reason = reasonBoundToShownList(typed, detail);
    }
  }, [requestReason, toast]);

  const value = useMemo(() => ({ runWithBelowCostApproval }), [runWithBelowCostApproval]);
  return (
    <BelowCostApprovalContext.Provider value={value}>
      {children}
      <BelowCostApprovalModal
        key={promptId}
        open={open}
        detail={detail}
        initialReason={initialReason}
        onCancel={() => finishPrompt(null)}
        onConfirm={finishPrompt}
      />
    </BelowCostApprovalContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useBelowCostApproval(): ContextValue {
  return useContext(BelowCostApprovalContext);
}
