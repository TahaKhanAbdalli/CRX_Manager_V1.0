import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import CustomerDocuments from './CustomerDocuments';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(), upload: vi.fn(), insert: vi.fn(), read: vi.fn(), log: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ profile: { id: 'rep', role: 'sales_rep' } }) }));
vi.mock('../../lib/customerDocumentFiles', () => ({ uploadCustomerDocumentFile: mocks.upload }));
vi.mock('../../lib/activityLogger', () => ({ logActivity: mocks.log }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../../lib/db', async (original) => ({
  ...await original<typeof import('../../lib/db')>(),
  supabase: { from: () => {
    const filters: Record<string, unknown> = {};
    const chain = {
      select: () => chain, order: () => chain, limit: () => chain,
      eq: (key: string, value: unknown) => { filters[key] = value; return chain; },
      is: () => chain,
      insert: (row: unknown) => ({ select: () => ({ single: () => mocks.insert(row) }) }),
      then: (resolve: (value: unknown) => void) => resolve(mocks.read(filters)),
    };
    return chain;
  } },
}));

const form = (open: boolean) => <CustomerDocuments customerId="farm" userId="rep" open={open} />;
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Upload document' }));
const failure = { data: null, error: new Error('Lost reply') };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.upload.mockResolvedValue('farm/one.pdf');
  mocks.read.mockReturnValue({ data: [], error: null });
});

async function prepare() {
  const view = render(form(true));
  await screen.findByText(/No documents have been uploaded/);
  fireEvent.change(screen.getByLabelText('File'), {
    target: { files: [new File(['abc'], 'test.pdf', { type: 'application/pdf' })] },
  });
  return view;
}

it('recognizes a committed upload after a lost reply and clears only the submitted draft', async () => {
  const view = await prepare();
  mocks.insert.mockImplementation(async (row) => {
    mocks.read.mockReturnValue({ data: [{ ...row, id: 'saved', deleted_at: null }], error: null });
    return failure;
  });
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Document uploaded'));
  view.rerender(form(false));
  view.rerender(form(true));
  expect(await screen.findByLabelText('Download test.pdf')).toBeVisible();
  expect(screen.queryByText(/Selected:/)).toBeNull();
  expect(mocks.log).toHaveBeenCalledTimes(1);
});

it('does not transfer bytes again on an unconfirmed insert, including after closing the fold', async () => {
  const view = await prepare();
  mocks.insert.mockResolvedValueOnce(failure).mockImplementation(async (row) => ({ data: { ...row, id: 'saved' }, error: null }));
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
  view.rerender(form(false));
  view.rerender(form(true));
  fireEvent.click(screen.getByRole('button', { name: 'Retry save for test.pdf' }));
  await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(2));
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  expect(mocks.insert.mock.calls[1]).toEqual(mocks.insert.mock.calls[0]);
});

it('keeps edits made after a lost reply when the original row becomes visible on retry', async () => {
  await prepare();
  mocks.insert.mockResolvedValueOnce(failure);
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
  const notes = screen.getByLabelText(/Notes/);
  fireEvent.change(notes, { target: { value: 'Newer draft' } });
  mocks.read.mockReturnValue({ data: [{ ...mocks.insert.mock.calls[0][0], id: 'saved' }], error: null });
  fireEvent.click(screen.getByRole('button', { name: 'Retry save for test.pdf' }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Document uploaded'));
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  expect(mocks.insert).toHaveBeenCalledTimes(1);
  expect(notes).toHaveValue('Newer draft');
});

it('keeps the draft without offering retry for a refused first save', async () => {
  await prepare();
  fireEvent.change(screen.getByLabelText(/Notes/), { target: { value: 'Keep me' } });
  mocks.insert.mockResolvedValueOnce({ data: null, error: { code: '42501' } });
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/permission/i)));
  expect(screen.queryByText(/Save unconfirmed/)).toBeNull();
  expect(screen.getByLabelText(/Notes/)).toHaveValue('Keep me');
  expect(mocks.log).not.toHaveBeenCalled();
});

it('retires a refused retry but still guards against a copy of the uncertain first save', async () => {
  await prepare();
  mocks.insert.mockResolvedValueOnce(failure).mockResolvedValueOnce({ data: null, error: { code: '42501' } });
  submit();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry save for test.pdf' }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/permission.*first save/i)));
  expect(screen.queryByText(/Save unconfirmed/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry save for test.pdf' })).toBeNull();
  submit();
  expect(await screen.findByRole('button', { name: 'Upload another copy' })).toBeVisible();
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  expect(mocks.insert).toHaveBeenCalledTimes(2);
  expect(mocks.log).not.toHaveBeenCalled();
});

it('retains a lost save when only the receipt read is refused', async () => {
  await prepare();
  mocks.insert.mockResolvedValueOnce(failure);
  mocks.read.mockReturnValueOnce({ data: [], error: null }).mockReturnValueOnce({ data: null, error: { code: '42501' } });
  submit();
  expect(await screen.findByRole('button', { name: 'Retry save for test.pdf' })).toBeVisible();
  expect(mocks.upload).toHaveBeenCalledTimes(1);
});

it('never reports success for a path conflict without a visible receipt', async () => {
  await prepare();
  mocks.insert.mockResolvedValue({ data: null, error: { code: '23505' } });
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.stringMatching(/no longer visible/)));
  expect(screen.queryByText(/Save unconfirmed/)).toBeNull();
  expect(mocks.log).not.toHaveBeenCalled();
  expect(mocks.upload).toHaveBeenCalledTimes(1);
});

it('can still confirm the first save after submitting a second document', async () => {
  await prepare();
  mocks.insert.mockResolvedValueOnce(failure).mockImplementation(async (row) => ({ data: { ...row, id: 'saved' }, error: null }));
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
  mocks.upload.mockResolvedValue('farm/two.pdf');
  fireEvent.change(screen.getByLabelText('File'), {
    target: { files: [new File(['def'], 'next.pdf', { type: 'application/pdf' })] },
  });
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('success', 'Document uploaded'));
  fireEvent.change(screen.getByLabelText(/Notes/), { target: { value: 'Next draft' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Retry save for test.pdf' }));
  await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(3));
  expect(mocks.insert.mock.calls[2]).toEqual(mocks.insert.mock.calls[0]);
  expect(mocks.upload).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText(/Notes/)).toHaveValue('Next draft');
});

it('never silently submits a frozen expiration date from the main upload button', async () => {
  await prepare();
  const expiration = screen.getByLabelText('Expiration date');
  fireEvent.change(expiration, { target: { value: '2027-01-01' } });
  mocks.insert.mockResolvedValueOnce(failure).mockImplementation(async (row) => ({ data: { ...row, id: 'saved' }, error: null }));
  submit();
  await screen.findByRole('button', { name: 'Retry save for test.pdf' });
  fireEvent.change(expiration, { target: { value: '2027-02-01' } });
  submit();
  const confirm = await screen.findByRole('button', { name: 'Upload another copy' });
  expect(mocks.insert).toHaveBeenCalledTimes(1);
  mocks.upload.mockResolvedValue('farm/two.pdf');
  fireEvent.click(confirm);
  await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(2));
  expect(mocks.insert.mock.calls[1][0]).toMatchObject({ expiration_date: '2027-02-01', storage_path: 'farm/two.pdf' });
});

it('reuses the same path if the receipt read fails too', async () => {
  await prepare();
  mocks.insert.mockResolvedValueOnce(failure).mockImplementation(async (row) => ({ data: { ...row, id: 'saved' }, error: null }));
  mocks.read.mockReturnValueOnce({ data: [], error: null }).mockReturnValueOnce(failure);
  submit();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry save for test.pdf' }));
  await waitFor(() => expect(mocks.insert).toHaveBeenCalledTimes(2));
  expect(mocks.insert.mock.calls[1]).toEqual(mocks.insert.mock.calls[0]);
  expect(mocks.upload).toHaveBeenCalledTimes(1);
});

it('does not start a transfer if the customer form unmounts during the duplicate check', async () => {
  const view = await prepare();
  let finish!: () => void;
  mocks.read.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ data: [], error: null }); }));
  submit();
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
  view.unmount();
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.upload).not.toHaveBeenCalled();
});

it('warns about an unsaved first upload if the user leaves during transfer', async () => {
  const view = await prepare();
  let finish!: () => void;
  mocks.upload.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve('farm/one.pdf'); }));
  submit();
  await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
  view.unmount();
  finish();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/upload stopped.*not saved/i)));
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(mocks.log).not.toHaveBeenCalled();
});

it('logs a confirmed retry once even if the customer page closes during the check', async () => {
  const view = await prepare();
  mocks.insert.mockResolvedValueOnce(failure);
  submit();
  const retry = await screen.findByRole('button', { name: 'Retry save for test.pdf' });
  const row = { ...mocks.insert.mock.calls[0][0], id: 'saved' };
  let finish!: () => void;
  mocks.read.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ data: [row], error: null }); }));
  fireEvent.click(retry);
  view.unmount();
  finish();
  await waitFor(() => expect(mocks.log).toHaveBeenCalledTimes(1));
  expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'saved', performedBy: 'rep' }));
  expect(mocks.insert).toHaveBeenCalledTimes(1);
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  expect(mocks.toast).not.toHaveBeenCalledWith('success', expect.any(String));
});

it('reports an interrupted retry if the user leaves during the receipt check', async () => {
  const view = await prepare();
  mocks.insert.mockResolvedValueOnce(failure);
  submit();
  const retry = await screen.findByRole('button', { name: 'Retry save for test.pdf' });
  let finish!: () => void;
  mocks.read.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ data: [], error: null }); }));
  fireEvent.click(retry);
  view.unmount();
  finish();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('warning', expect.stringMatching(/retry stopped/i)));
  expect(mocks.insert).toHaveBeenCalledTimes(1);
});

it('does not upload when checking for an existing file fails', async () => {
  await prepare();
  mocks.read.mockReturnValue(failure);
  submit();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('error', expect.any(String)));
  expect(mocks.upload).not.toHaveBeenCalled();
});
