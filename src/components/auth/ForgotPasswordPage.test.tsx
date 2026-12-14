import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ForgotPasswordPage from './ForgotPasswordPage';

const resetPasswordForEmail = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ session: null as { user: { id: string } } | null }));
vi.mock('../../lib/db', () => ({ supabase: { auth: { resetPasswordForEmail } } }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));

describe('ForgotPasswordPage', () => {
  beforeEach(() => {
    resetPasswordForEmail.mockReset();
    auth.session = null;
  });

  it('confirms the first send and keeps the corrected draft for a deliberate second send', async () => {
    let resolveRequest!: (value: { error: null }) => void;
    resetPasswordForEmail.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));
    render(<MemoryRouter><ForgotPasswordPage /></MemoryRouter>);
    const input = screen.getByLabelText('Email Address');
    fireEvent.change(input, { target: { value: 'first@example.com' } });
    const form = input.closest('form')!;
    fireEvent.submit(form);
    fireEvent.change(input, { target: { value: 'second@example.com' } });
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
    fireEvent.submit(form);
    expect(resetPasswordForEmail).toHaveBeenCalledTimes(1);
    await act(async () => resolveRequest({ error: null }));
    expect(screen.getByRole('status')).toHaveTextContent('first@example.com');
    expect(input).toHaveValue('second@example.com');
    expect(resetPasswordForEmail).toHaveBeenNthCalledWith(1, 'first@example.com', expect.any(Object));
    expect(resetPasswordForEmail).toHaveBeenCalledTimes(1);

    const resend = Promise.withResolvers<{ error: null }>();
    resetPasswordForEmail.mockReturnValueOnce(resend.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Send Reset Link' }));
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
    expect(screen.getByRole('status')).not.toHaveTextContent('Select Send Reset Link');
    await act(async () => resend.resolve({ error: null }));
    expect(await screen.findByRole('heading', { name: 'Check Your Email' })).toBeInTheDocument();
    expect(screen.getByText('second@example.com')).toBeInTheDocument();
    expect(resetPasswordForEmail).toHaveBeenNthCalledWith(2, 'second@example.com', expect.any(Object));
    expect(resetPasswordForEmail).toHaveBeenCalledTimes(2);
  });

  it('names the failed request address when the draft has changed and confirms the retry', async () => {
    const pending = Promise.withResolvers<{ error: { message: string } }>();
    resetPasswordForEmail.mockReturnValueOnce(pending.promise);
    resetPasswordForEmail.mockResolvedValueOnce({ error: null });
    render(<MemoryRouter><ForgotPasswordPage /></MemoryRouter>);
    const input = screen.getByLabelText('Email Address');
    fireEvent.change(input, { target: { value: 'first@example.com' } });
    fireEvent.submit(input.closest('form')!);
    fireEvent.change(input, { target: { value: 'second@example.com' } });
    await act(async () => pending.resolve({ error: { message: 'Please retry' } }));
    expect(screen.getByRole('alert')).toHaveTextContent('Reset request for first@example.com failed. Please retry');
    expect(input).toHaveValue('second@example.com');
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByText('second@example.com')).toBeInTheDocument();
  });

  it('recovers from a thrown email request and keeps the address for retry', async () => {
    resetPasswordForEmail.mockRejectedValueOnce(new Error('offline'));
    resetPasswordForEmail.mockResolvedValueOnce({ error: null });
    render(<MemoryRouter><ForgotPasswordPage /></MemoryRouter>);
    const input = screen.getByLabelText('Email Address');
    fireEvent.change(input, { target: { value: 'retry@example.com' } });
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
    expect(input).toHaveValue('retry@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Send Reset Link' }));
    expect(await screen.findByText('retry@example.com')).toBeInTheDocument();
  });

  it.each([
    [null, 'Back to Sign In', '/login'],
    [{ user: { id: 'signed-in' } }, 'Back to Home', '/'],
  ])('links both views to the destination for the current session', async (session, label, path) => {
    auth.session = session;
    resetPasswordForEmail.mockResolvedValue({ error: null });
    render(<MemoryRouter><ForgotPasswordPage /></MemoryRouter>);
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', path);
    const input = screen.getByLabelText('Email Address');
    fireEvent.change(input, { target: { value: 'account@example.com' } });
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByRole('heading', { name: 'Check Your Email' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', path);
  });
});
