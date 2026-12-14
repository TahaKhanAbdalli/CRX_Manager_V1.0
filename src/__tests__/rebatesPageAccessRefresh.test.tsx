import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ProtectedRoute from '../components/auth/ProtectedRoute';

const mockAuth = {
  session: { user: { id: '123' } },
  profile: { id: '123', role: 'sales_rep', is_active: true },
  loading: false,
  deniedPages: [] as string[],
};
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => mockAuth }));

const app = () => (
  <MemoryRouter initialEntries={['/rebates']}>
    <Routes>
      <Route path="/rebates" element={<ProtectedRoute><div>Rebate claims</div></ProtectedRoute>} />
      <Route path="/" element={<div>Dashboard</div>} />
    </Routes>
  </MemoryRouter>
);

describe('Rebates page access refresh', () => {
  it('removes an already-open Rebates page when Page Access later denies it', () => {
    const { rerender } = render(app());
    expect(screen.getByText('Rebate claims')).toBeInTheDocument();

    // The profile refresh (tab focus) brings in the new deny list.
    mockAuth.deniedPages = ['rebates'];
    rerender(app());
    expect(screen.queryByText('Rebate claims')).not.toBeInTheDocument();
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
  });
});
