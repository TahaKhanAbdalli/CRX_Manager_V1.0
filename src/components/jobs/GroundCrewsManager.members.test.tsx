/** Ground crews: a slower member load for a crew opened earlier never fills another crew's list (#3718). */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import GroundCrewsManager from './GroundCrewsManager';
import type { GroundCrew } from '../../types';

vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'admin-1', role: 'admin' } }) }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));

const h = vi.hoisted(() => ({
  save: vi.fn(),
  pending: new Map<string, (rows: unknown[] | null) => void>(),
}));

vi.mock('../../lib/db', async (original) => ({
  checkMutationResult: (await original<typeof import('../../lib/db')>()).checkMutationResult,
  supabase: {
    from: () => {
      let crewId = '';
      const chain = {
        insert: () => ({ select: h.save }),
        select: () => chain,
        eq: (_col: string, v: string) => { crewId = v; return chain; },
        order: () => new Promise((resolve) => h.pending.set(crewId, (rows) => resolve(rows === null ? { data: null, error: { message: 'offline' } } : { data: rows, error: null }))),
      };
      return chain;
    },
  },
}));

const crews = [
  { id: 'crew-a', name: 'Crew A', is_active: true },
  { id: 'crew-b', name: 'Crew B', is_active: true },
] as unknown as GroundCrew[];

describe('GroundCrewsManager members', () => {
  it.each(['Bea', 'Al'])('keeps the next draft "%s" when an add finishes (#3729)', async (next) => {
    let saved!: () => void;
    h.save.mockClear().mockReturnValueOnce(new Promise((resolve) => {
      saved = () => resolve({ data: [{ id: 'new', crew_id: 'crew-a', name: 'Al' }], error: null });
    }));
    render(<GroundCrewsManager open onClose={vi.fn()} crews={crews} onChanged={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /Members/ })[0]);
    h.pending.get('crew-a')!([]);
    await screen.findByText('No members yet.');
    const input = screen.getByLabelText('New member name');
    fireEvent.change(input, { target: { value: 'Al' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(h.save).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: next } });
    await act(async () => saved());
    expect(input).toHaveValue(next);
  });

  it('keeps the newer crew\'s members when an older, slower load finishes last (#3718)', async () => {
    render(<GroundCrewsManager open onClose={vi.fn()} crews={crews} onChanged={vi.fn()} />);
    const [membersA, membersB] = screen.getAllByRole('button', { name: /Members/ });
    fireEvent.click(membersA);
    fireEvent.click(membersB);
    h.pending.get('crew-b')!([{ id: 'm-b', crew_id: 'crew-b', name: 'Bea Crew B', is_active: true }]);
    expect(await screen.findByText('Bea Crew B')).toBeInTheDocument();
    // Crew A's older answer arrives last: it must not replace Crew B's members.
    h.pending.get('crew-a')!([{ id: 'm-a', crew_id: 'crew-a', name: 'Al Crew A', is_active: true }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Al Crew A')).not.toBeInTheDocument();
    expect(screen.getByText('Bea Crew B')).toBeInTheDocument();
  });

  it('shows loading, not "No members yet", until the crew\'s members arrive; a failure says so', async () => {
    h.pending.clear();
    render(<GroundCrewsManager open onClose={vi.fn()} crews={crews} onChanged={vi.fn()} />);
    const [membersA, membersB] = screen.getAllByRole('button', { name: /Members/ });
    fireEvent.click(membersA);
    expect(screen.getByText('Loading members…')).toBeInTheDocument();
    expect(screen.queryByText('No members yet.')).not.toBeInTheDocument();
    h.pending.get('crew-a')!([]);
    expect(await screen.findByText('No members yet.')).toBeInTheDocument();
    // Switching crews never shows crew A's (empty) result as crew B's.
    fireEvent.click(membersB);
    expect(screen.getByText('Loading members…')).toBeInTheDocument();
    h.pending.get('crew-b')!(null);
    expect(await screen.findByText(/Could not load members/)).toBeInTheDocument();
  });
});
