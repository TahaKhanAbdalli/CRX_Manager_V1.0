import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import NotificationsPanel from './NotificationsPanel';
import type { Notification } from '../../types';

const notification: Notification = {
  id: 'notification-1',
  user_id: 'user-1',
  notification_type: 'delivery_assigned',
  related_entity_type: null,
  related_entity_id: null,
  created_by: null,
  title: 'Your delivery was assigned',
  message: 'A delivery is ready to review.',
  created_at: '2026-12-01T12:00:00Z',
  is_read: false,
};

const mocks = vi.hoisted(() => ({
  profile: { id: 'user-1', role: 'admin' },
  notificationList: [] as Notification[],
  update: vi.fn(),
  delete: vi.fn(),
  matchMutation: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ profile: mocks.profile }) }));
vi.mock('../../hooks/useRealtimeSubscription', () => ({ useRealtimeNotifications: vi.fn() }));
vi.mock('../../lib/activityLogger', () => ({ withSenderNames: vi.fn(async rows => rows) }));
vi.mock('../../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('../../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db')>(),
  supabase: {
    from: () => ({
      select: (_columns: string, options?: { head: boolean }) => {
        if (options?.head) {
          return { eq: () => ({ eq: async () => ({ count: 1, error: null }) }) };
        }
        const query = {
          eq: () => query,
          order: () => query,
          limit: async () => ({ data: mocks.notificationList, error: null }),
        };
        return query;
      },
      update: mocks.update,
      delete: mocks.delete,
    }),
  },
}));

async function openBell(role: string) {
  mocks.profile.role = role;
  const router = createMemoryRouter([{ path: '*', element: <NotificationsPanel /> }], {
    initialEntries: ['/purchase-orders'],
  });
  render(<RouterProvider router={router} />);
  fireEvent.click(screen.getByRole('button', { name: /Notifications,/ }));
  await screen.findByText(mocks.notificationList[0].title);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.notificationList = [notification];
  mocks.matchMutation.mockReturnValue({ select: async () => ({ data: [notification], error: null }) });
  mocks.update.mockReturnValue({ eq: mocks.matchMutation });
  mocks.delete.mockReturnValue({ eq: mocks.matchMutation });
});

describe('NotificationsPanel permissions', () => {
  it.each(['sales_rep', 'driver', 'applicator', 'office', 'entity_recipient'])('lets %s mark a notification as read and hides Delete', async (role) => {
    await openBell(role);

    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith({ is_read: true }));
    expect(mocks.matchMutation).toHaveBeenCalledWith('id', notification.id);
  });

  it('lets an admin delete a notification and shows Mark as read', async () => {
    await openBell('admin');

    expect(screen.getByRole('button', { name: 'Mark as read' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledOnce());
    expect(mocks.matchMutation).toHaveBeenCalledWith('id', notification.id);
  });
});

describe('NotificationsPanel purchase order links', () => {
  it.each([
    { id: 'po-41', path: '/purchase-orders/po-41', expanded: 'false' },
    { id: null, path: '/purchase-orders', expanded: 'true' },
  ])('marks a Short shipment notice as read and leaves the browser at $path', async ({ id, path, expanded }) => {
    const notice = {
      ...notification,
      title: 'Short Shipment Received',
      message: 'A delivery had fewer usable items than ordered.',
      notification_type: 'po_damaged_received',
      related_entity_type: 'purchase_order',
      related_entity_id: id,
    };
    mocks.notificationList = [notice];
    const router = await openBell('admin');

    fireEvent.click(screen.getByRole('button', { name: /Short Shipment Received/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe(path));
    expect(screen.getByRole('button', { name: /Notifications,/ })).toHaveAttribute('aria-expanded', expanded);
    expect(mocks.update).toHaveBeenCalledWith({ is_read: true });
    expect(mocks.matchMutation).toHaveBeenCalledWith('id', notice.id);
  });
});
