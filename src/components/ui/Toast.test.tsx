import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ToastProvider, useToast } from './Toast';

const auth = vi.hoisted(() => ({ session: null as null | { user: { id: string } } }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));

// Helper component that triggers toasts
function ToastTrigger({ type, message }: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) {
  const { toast } = useToast();
  return <button onClick={() => toast(type, message)}>Show Toast</button>;
}

describe('ToastProvider + useToast', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders children', () => {
    render(
      <ToastProvider>
        <div>App content</div>
      </ToastProvider>
    );
    expect(screen.getByText('App content')).toBeInTheDocument();
  });

  it('shows a success toast when triggered', () => {
    render(
      <ToastProvider>
        <ToastTrigger type="success" message="Saved!" />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Toast'));
    expect(screen.getByText('Saved!')).toBeInTheDocument();
  });

  it('keeps toasts at the top, clear of the bottom nav and every dialog footer', () => {
    window.innerWidth = 375;
    render(
      <ToastProvider>
        <ToastTrigger type="success" message="Saved!" />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Toast'));

    // No dialog: where they always were, so a page's header buttons stay clear. Dialog open: the top.
    expect(document.querySelector('[data-toast-viewport]')).toHaveClass(
      'bottom-[calc(4.5rem+env(safe-area-inset-bottom)+0.75rem)]',
      'md:bottom-4',
      'md:right-4',
      '[body:has([data-modal-panel])_&]:bottom-auto',
      '[body:has([data-modal-panel])_&]:top-[calc(env(safe-area-inset-top)+0.75rem)]',
      '[body:has([data-modal-panel])_&]:max-md:right-[4.5rem]',
      '[body:has([data-modal-panel])_&]:md:top-[4.75rem]',
      '[body:has([data-modal-panel])_&]:md:right-1/2',
    );
    expect(document.querySelector('[data-toast-viewport]')?.className).not.toMatch(/(^| )(md:)?top-/);
    expect(screen.getByLabelText('Dismiss notification')).toHaveClass('h-11', 'w-11');
  });

  it('shows an error toast with alert role', () => {
    render(
      <ToastProvider>
        <ToastTrigger type="error" message="Something failed" />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Toast'));
    const toast = screen.getByRole('alert');
    expect(toast).toBeInTheDocument();
    expect(screen.getByText('Something failed')).toBeInTheDocument();
  });

  it('shows info toast with status role', () => {
    render(
      <ToastProvider>
        <ToastTrigger type="info" message="FYI info" />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Toast'));
    expect(screen.getByText('FYI info')).toBeInTheDocument();
    // The individual info toast should have role="status"
    const toastEl = screen.getByText('FYI info').closest('[role="status"][aria-live]');
    expect(toastEl).toBeInTheDocument();
  });

  it('removes toast after 4 seconds', () => {
    render(
      <ToastProvider>
        <ToastTrigger type="success" message="Will vanish" />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Toast'));
    expect(screen.getByText('Will vanish')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(4000);
    });

    expect(screen.queryByText('Will vanish')).not.toBeInTheDocument();
  });

  it('keeps a sticky toast until it is dismissed', () => {
    function StickyTrigger() {
      const { toast } = useToast();
      return <button onClick={() => toast('warning', 'Stays put', { sticky: true })}>Show Sticky</button>;
    }
    render(
      <ToastProvider>
        <StickyTrigger />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Sticky'));
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(screen.getByText('Stays put')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Dismiss notification'));
    expect(screen.queryByText('Stays put')).not.toBeInTheDocument();
  });

  it('drops a sticky toast when the signed-in user changes (sign-out)', () => {
    function StickyTrigger() {
      const { toast } = useToast();
      return <button onClick={() => toast('warning', 'Rep A note', { sticky: true })}>Show Sticky</button>;
    }
    auth.session = { user: { id: 'rep-a' } };
    const view = render(<ToastProvider><StickyTrigger /></ToastProvider>);
    fireEvent.click(screen.getByText('Show Sticky'));
    expect(screen.getByText('Rep A note')).toBeInTheDocument();

    auth.session = null;
    view.rerender(<ToastProvider><StickyTrigger /></ToastProvider>);
    expect(screen.queryByText('Rep A note')).not.toBeInTheDocument();
  });

  it('cancels pending hide timers when the provider unmounts', () => {
    const { unmount } = render(
      <ToastProvider>
        <ToastTrigger type="success" message="Left open" />
      </ToastProvider>
    );
    fireEvent.click(screen.getByText('Show Toast'));
    fireEvent.click(screen.getByText('Show Toast'));
    expect(vi.getTimerCount()).toBe(2);

    unmount();

    // A timer left running would fire after a test file's DOM is gone ("window is not defined", #3314).
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes toast when dismiss button is clicked', () => {
    render(
      <ToastProvider>
        <ToastTrigger type="success" message="Dismiss me" />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Toast'));
    expect(screen.getByText('Dismiss me')).toBeInTheDocument();

    const dismissBtn = screen.getByLabelText('Dismiss notification');
    fireEvent.click(dismissBtn);
    expect(screen.queryByText('Dismiss me')).not.toBeInTheDocument();
  });

  it('can show multiple toasts simultaneously', () => {
    function MultiTrigger() {
      const { toast } = useToast();
      return (
        <>
          <button onClick={() => toast('success', 'First')}>Toast 1</button>
          <button onClick={() => toast('error', 'Second')}>Toast 2</button>
        </>
      );
    }

    render(
      <ToastProvider>
        <MultiTrigger />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Toast 1'));
    fireEvent.click(screen.getByText('Toast 2'));

    expect(screen.getByText('First')).toBeInTheDocument();
    expect(screen.getByText('Second')).toBeInTheDocument();
  });

  it('applies the icon circle colour for each toast type', () => {
    function TypeTrigger() {
      const { toast } = useToast();
      return (
        <>
          <button onClick={() => toast('success', 'msg-success')}>Btn S</button>
          <button onClick={() => toast('error', 'msg-error')}>Btn E</button>
          <button onClick={() => toast('info', 'msg-info')}>Btn I</button>
          <button onClick={() => toast('warning', 'msg-warn')}>Btn W</button>
        </>
      );
    }

    render(
      <ToastProvider>
        <TypeTrigger />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Btn S'));
    const successToast = screen.getByText('msg-success').parentElement?.querySelector('[class*="bg-emerald-50"]');
    expect(successToast).toBeInTheDocument();

    fireEvent.click(screen.getByText('Btn E'));
    const errorToast = screen.getByText('msg-error').parentElement?.querySelector('[class*="bg-red-50"]');
    expect(errorToast).toBeInTheDocument();

    fireEvent.click(screen.getByText('Btn I'));
    const infoToast = screen.getByText('msg-info').parentElement?.querySelector('[class*="bg-sky-50"]');
    expect(infoToast).toBeInTheDocument();

    fireEvent.click(screen.getByText('Btn W'));
    const warnToast = screen.getByText('msg-warn').parentElement?.querySelector('[class*="bg-amber-50"]');
    expect(warnToast).toBeInTheDocument();
  });
});
