import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ActionMenu, { type ActionMenuItem } from './ActionMenu';

const make = (over: Partial<Record<string, Partial<ActionMenuItem>>> = {}): ActionMenuItem[] => [
  { id: 'delete', label: 'Delete quote', danger: true, onAction: vi.fn(), ...over.delete },
  { id: 'pdf', label: 'Download PDF', onAction: vi.fn(), ...over.pdf },
  { id: 'dup', label: 'Duplicate', onAction: vi.fn(), ...over.dup },
];

describe('ActionMenu', () => {
  it('opens and runs an item', () => {
    const items = make();
    render(<ActionMenu label="More actions" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download PDF' }));
    expect(items[1].onAction).toHaveBeenCalledTimes(1);
  });

  it('a long menu gets the thin scrollbar and scroll shadows', () => {
    render(<ActionMenu label="More actions" items={make()} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menu')).toHaveClass('scroll-thin', 'scroll-shadows');
  });

  it('danger items come last', () => {
    render(<ActionMenu label="More actions" items={make()} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const names = screen.getAllByRole('menuitem').map((el) => el.textContent);
    expect(names).toEqual(['Download PDF', 'Duplicate', 'Delete quote']);
  });

  it('groups items under a header', () => {
    const items = make({ pdf: { group: 'Export' } });
    render(<ActionMenu label="More actions" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('group', { name: 'Export' })).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
      'Duplicate',
      'Download PDF',
      'Delete quote',
    ]);
  });

  it('disabled item shows its reason and does not run', () => {
    const items = make({ dup: { disabled: true, disabledReason: 'Save the quote first' } });
    render(<ActionMenu label="More actions" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const item = screen.getByRole('menuitem', { name: 'Duplicate' });
    expect(screen.getByText('Save the quote first')).toBeInTheDocument();
    expect(item).toHaveAccessibleDescription('Save the quote first');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    expect(items[2].onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('a disabled item takes keyboard focus but never runs or closes the menu', async () => {
    const items = make({ dup: { disabled: true, disabledReason: 'Save the quote first' } });
    render(<ActionMenu label="More actions" items={items} />);
    const trigger = screen.getByRole('button', { name: 'More actions' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyUp(trigger, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Download PDF' })).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    const dup = screen.getByRole('menuitem', { name: 'Duplicate' });
    expect(dup).toHaveFocus();
    expect(dup).toHaveAttribute('aria-disabled', 'true');
    expect(dup).toHaveAccessibleDescription('Save the quote first');
    for (const key of ['Enter', ' ']) {
      fireEvent.keyDown(document.activeElement!, { key });
      fireEvent.keyUp(document.activeElement!, { key });
      expect(items[2].onAction).not.toHaveBeenCalled();
      expect(screen.getByRole('menu')).toBeInTheDocument();
      expect(dup).toHaveFocus();
    }
    fireEvent.click(dup);
    expect(items[2].onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Delete quote' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    fireEvent.keyUp(document.activeElement!, { key: 'Enter' });
    expect(items[0].onAction).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('a disabled item without a reason ignores a touch tap and keeps the menu open, while an enabled tap runs once and closes', async () => {
    const items = make({ dup: { disabled: true } });
    render(<ActionMenu label="More actions" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const touch = { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, width: 1, height: 1 };
    const tap = (el: Element) => {
      fireEvent.pointerDown(el, { ...touch, buttons: 1, pressure: 0.5 });
      fireEvent.pointerUp(el, { ...touch, buttons: 0, pressure: 0 });
      fireEvent.click(el, { button: 0, detail: 1 });
    };
    const dup = screen.getByRole('menuitem', { name: 'Duplicate' });
    expect(dup).toHaveAttribute('aria-disabled', 'true');
    expect(dup).toHaveAccessibleDescription('');
    tap(dup);
    expect(items[2].onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
    const pdf = screen.getByRole('menuitem', { name: 'Download PDF' });
    expect(pdf).not.toHaveAttribute('aria-disabled');
    expect(pdf).toHaveAccessibleDescription('');
    tap(pdf);
    expect(items[1].onAction).toHaveBeenCalledTimes(1);
    expect(items[2].onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(items[1].onAction).toHaveBeenCalledTimes(1);
  });

  it('a disabled grouped item keeps its reason and an enabled item still closes the menu', async () => {
    const items = make({ pdf: { group: 'Export', disabled: true, disabledReason: 'No PDF yet' } });
    render(<ActionMenu label="More actions" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const pdf = screen.getByRole('menuitem', { name: 'Download PDF' });
    expect(pdf).toHaveAttribute('aria-disabled', 'true');
    expect(pdf).toHaveAccessibleDescription('No PDF yet');
    fireEvent.click(pdf);
    expect(items[1].onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    expect(items[2].onAction).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });

  it('enabled items are not marked disabled', () => {
    render(<ActionMenu label="More actions" items={make()} />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Download PDF' })).not.toHaveAttribute('aria-disabled');
  });

  it('a disabled trigger does not open the menu', () => {
    render(<ActionMenu label="More actions" items={make()} disabled />);
    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('works by keyboard and returns focus to the trigger', async () => {
    const items = make();
    render(<ActionMenu label="More actions" items={items} />);
    const trigger = screen.getByRole('button', { name: 'More actions' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyUp(trigger, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('menu')).toBeInTheDocument());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    fireEvent.keyUp(document.activeElement!, { key: 'Enter' });
    // Enter opens on the first item (Download PDF); ArrowDown moves to the second (Duplicate).
    expect(items[2].onAction).toHaveBeenCalledTimes(1);
    expect(items[1].onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('renders a text trigger', () => {
    render(<ActionMenu label="Create order" items={make()} trigger={{ text: 'Create order', variant: 'primary' }} />);
    expect(screen.getByRole('button', { name: 'Create order' })).toBeInTheDocument();
  });
});
