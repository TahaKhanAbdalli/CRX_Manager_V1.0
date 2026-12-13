import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import CustomerFinancingSection from './CustomerFinancingSection';

const { readAccounts } = vi.hoisted(() => ({ readAccounts: vi.fn() }));

vi.mock('../../lib/db', () => ({
  checkMutationResult: vi.fn(),
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({ abortSignal: () => ({ maybeSingle: readAccounts }) }),
      }),
    }),
  },
}));

it('loads account numbers in browsers without AbortSignal.any', async () => {
  readAccounts.mockResolvedValue({ data: null, error: null });
  vi.stubGlobal('AbortSignal', {});
  try {
    render(<CustomerFinancingSection customerId="test-customer" onDirtyChange={vi.fn()} onSavingChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show account numbers' }));
    expect(await screen.findByRole('textbox', { name: /^CFA$/ })).toHaveValue('');
    expect(readAccounts).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
