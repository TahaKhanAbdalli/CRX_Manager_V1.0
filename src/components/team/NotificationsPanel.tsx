import { useState, useEffect, useRef, useCallback } from 'react';
import { Bell, Check, Trash2, X } from 'lucide-react';
import { supabase, checkMutationResult } from '../../lib/db';
import { Sentry } from '../../lib/sentry';
import { withSenderNames } from '../../lib/activityLogger';
import type { Notification } from '../../types';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../ui/Toast';
import { useRealtimeNotifications } from '../../hooks/useRealtimeSubscription';
import { useNavigate } from 'react-router-dom';
import { toSentryError } from '../../lib/sentryError';
import { notificationRoute } from '../../lib/notificationRoutes';

export default function NotificationsPanel() {
  const { profile } = useAuth();
  const canDeleteNotifications = profile?.role === 'admin';
  const { toast } = useToast();
  const navigate = useNavigate();
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  // Unread notifications in the database; null when the count could not be read.
  const [unreadCount, setUnreadCount] = useState<number | null>(0);
  const loadSeq = useRef(0);
  // Whose notifications are on screen (null: nobody's).
  const shownProfileId = useRef<string | null>(null);
  // The last list read failed: the dropdown says so instead of "No notifications".
  const [listFailed, setListFailed] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const closePanel = () => {
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  const fetchNotifications = useCallback(async () => {
    const seq = ++loadSeq.current;
    // Signed out, or another person signed in: drop the last account's list and
    // count at once (the bumped sequence also discards any read of theirs still in
    // flight), rather than leaving them up, clickable, until the new read lands.
    if (shownProfileId.current !== (profile?.id ?? null)) {
      shownProfileId.current = profile?.id ?? null;
      setNotifications([]);
      setUnreadCount(0);
      setListFailed(false);
      setLoading(Boolean(profile));
    }
    if (!profile) return;

    // The dropdown shows the newest 20 on purpose; the badge counts every unread
    // notification in the database (it used to count only the unread among those 20).
    const [listRes, unreadRes] = await Promise.all([
      supabase
        .from('notifications')
        .select('*')
        .eq('user_id', profile.id)
        .order('created_at', { ascending: false })
        .order('id')
        .limit(20),
      supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', profile.id)
        .eq('is_read', false),
    ]);
    // Realtime events can start several refreshes; only the newest may set state.
    if (seq !== loadSeq.current) return;

    // An unknown count shows a warning badge, never a number that looks right.
    setUnreadCount(unreadRes.error || typeof unreadRes.count !== 'number' ? null : unreadRes.count);
    if (unreadRes.error) {
      Sentry.captureException(unreadRes.error, { extra: { context: 'count_unread_notifications' } });
    }
    if (listRes.error) {
      toast('error', 'Failed to load notifications');
      // Never leave an earlier list (possibly another signed-in account's) on screen.
      setNotifications([]);
      setListFailed(true);
      setLoading(false);
      return;
    }
    const rows = await withSenderNames((listRes.data || []) as Notification[]);
    if (seq !== loadSeq.current) return;
    setNotifications(rows);
    setListFailed(false);
    setLoading(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile]);

  useEffect(() => {
    // Runs signed out too, so the last account's notifications are cleared.
    fetchNotifications();
  }, [profile, fetchNotifications]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  useRealtimeNotifications(profile?.id || '', fetchNotifications);

  const markAsRead = async (notificationId: string) => {
    try {
      const result = await supabase
        .from('notifications')
        .update({ is_read: true })
        .eq('id', notificationId)
        .select();
      checkMutationResult(result, 'Mark notification as read');
    } catch (err) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'Failed to mark notification as read' } });
      toast('error', 'Failed to update notification');
    }
    fetchNotifications();
  };

  const markAllAsRead = async () => {
    if (!profile) return;

    try {
      const result = await supabase
        .from('notifications')
        .update({ is_read: true })
        .eq('user_id', profile.id)
        .eq('is_read', false)
        .select();
      // Zero rows is a valid outcome for this filtered bulk update — a realtime
      // or other-tab read may have already cleared the unread rows after the
      // unreadCount>0 button guard. Only a real error counts as failure; do NOT
      // use checkMutationResult here, which treats an empty result array as
      // denial and would surface a false "Failed to update" toast on a no-op.
      // Mirrors src/pages/Notifications.tsx markAllRead.
      if (result.error) throw result.error;
    } catch (err) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'Failed to mark all notifications as read' } });
      toast('error', 'Failed to update notification');
    }
    fetchNotifications();
  };

  const deleteNotification = async (notificationId: string) => {
    if (!canDeleteNotifications) return;
    try {
      const result = await supabase
        .from('notifications')
        .delete()
        .eq('id', notificationId)
        .select();
      checkMutationResult(result, 'Delete notification');
    } catch (err) {
      Sentry.captureException(toSentryError(err), { extra: { context: 'Failed to delete notification' } });
      toast('error', 'Failed to update notification');
    }
    fetchNotifications();
  };

  const handleNotificationClick = (notification: Notification) => {
    if (!notification.is_read) void markAsRead(notification.id);

    const { related_entity_type: type, related_entity_id: id, notification_type } = notification;
    if (type === 'team_note' || type === 'purchase_order'
      || (type === 'delivery' && notification_type === 'delivery_issue_reported')) {
      const route = notificationRoute(type, id);
      if (route) {
        setIsOpen(false);
        navigate(route);
      }
    }
  };

  const formatTime = (timestamp: string) => {
    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;
    return date.toLocaleDateString();
  };

  const countUnknown = unreadCount === null;
  // With the count unknown, Mark all still shows when any loaded one is unread.
  const hasUnread = countUnknown ? notifications.some((n) => !n.is_read) : unreadCount > 0;

  return (
    <div
      className="relative"
      ref={panelRef}
      onKeyDown={(event) => {
        if (isOpen && event.key === 'Escape') {
          event.stopPropagation();
          closePanel();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={isOpen}
        aria-label={countUnknown ? 'Notifications, unread count unavailable' : `Notifications, ${unreadCount} unread`}
        onClick={() => setIsOpen(!isOpen)}
        className="relative p-2 text-secondary hover:text-nav-dark rounded-lg hover:bg-gray-100 transition-colors"
        title={countUnknown ? 'Notifications (unread count could not be loaded)' : 'Notifications'}
      >
        <Bell className="w-5 h-5" />
        {countUnknown ? (
          <span className="absolute top-1 right-1 w-4 h-4 bg-amber-500 rounded-full text-white text-xs flex items-center justify-center font-medium" aria-label="Unread count could not be loaded">
            !
          </span>
        ) : unreadCount > 0 && (
          <span className="absolute top-1 right-1 w-4 h-4 bg-red-500 rounded-full text-white text-xs flex items-center justify-center font-medium">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="absolute right-0 mt-2 w-96 max-w-[calc(100vw_-_1.25rem)] bg-white rounded-xl shadow-lg border border-gray-200 z-50">
          <div className="p-3 sm:p-4 border-b border-gray-200 flex items-center justify-between gap-2">
            <h3 className="font-semibold text-nav-dark flex flex-wrap items-center gap-2">
              <Bell className="w-5 h-5 shrink-0" />
              Notifications
              {!countUnknown && unreadCount > 0 && (
                <span className="px-2 py-0.5 bg-red-100 text-red-600 text-xs font-medium rounded-full">
                  {unreadCount.toLocaleString()} unread
                </span>
              )}
            </h3>
            <div className="flex shrink-0 items-center gap-1">
              {hasUnread && (
                <button
                  type="button"
                  onClick={markAllAsRead}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-secondary hover:text-crx-green md:min-h-8 md:min-w-8"
                  title="Mark all as read"
                >
                  <Check className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={closePanel}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-secondary hover:text-nav-dark md:min-h-8 md:min-w-8"
                title="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="max-h-[min(24rem,calc(100dvh_-_11rem))] overflow-y-auto">
            {loading ? (
              <div className="p-4 space-y-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="animate-pulse">
                    <div className="h-4 bg-gray-200 rounded w-3/4 mb-2" />
                    <div className="h-3 bg-gray-200 rounded w-1/2" />
                  </div>
                ))}
              </div>
            ) : listFailed ? (
              // Not "No notifications": a failed read must not look like an empty inbox.
              <p role="alert" className="p-8 text-center text-sm text-red-600">Notifications could not be loaded.</p>
            ) : notifications.length === 0 ? (
              <div className="p-8 text-center">
                <Bell className="w-12 h-12 text-gray-300 mx-auto mb-2" />
                <p className="text-sm text-secondary">No notifications</p>
              </div>
            ) : (
              <div className="divide-y divide-gray-100">
                {notifications.map((notification) => (
                  <div
                    key={notification.id}
                    className={`flex items-start gap-2 p-3 sm:p-4 hover:bg-gray-50 transition-colors ${
                      !notification.is_read ? 'bg-blue-50/50' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="flex-1 min-w-0 min-h-11 rounded text-left"
                      onClick={() => handleNotificationClick(notification)}
                    >
                      <span className="flex items-center gap-2">
                        {!notification.is_read && (
                          <span className="w-2 h-2 bg-blue-500 rounded-full shrink-0">
                            <span className="sr-only">Unread</span>
                          </span>
                        )}
                        <span className="min-w-0 break-words text-sm font-medium text-nav-dark">
                          {notification.title}
                        </span>
                      </span>
                      <span className={`text-xs text-secondary mt-1 break-words ${notification.notification_type === 'delivery_issue_reported' ? 'block whitespace-pre-wrap' : 'line-clamp-2'}`}>
                        {notification.message}
                      </span>
                      {notification.sender_name && (
                        <span className="block text-xs text-secondary mt-0.5 break-words">From {notification.sender_name}</span>
                      )}
                      <span className="block text-xs text-gray-400 mt-1">
                        {formatTime(notification.created_at)}
                      </span>
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
                      {!notification.is_read && (
                        <button
                          type="button"
                          onClick={() => void markAsRead(notification.id)}
                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-secondary hover:text-crx-green md:min-h-8 md:min-w-8"
                          title="Mark as read"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {canDeleteNotifications && (
                        <button
                          type="button"
                          onClick={() => void deleteNotification(notification.id)}
                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-secondary hover:text-red-500 md:min-h-8 md:min-w-8"
                          aria-label="Delete"
                          title="Delete"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {notifications.length > 0 && (
            <div className="p-3 border-t border-gray-200 text-center">
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  navigate('/notifications');
                }}
                className="min-h-11 md:min-h-8 text-sm text-crx-green hover:text-crx-green/80 font-medium"
              >
                View All Notifications
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
