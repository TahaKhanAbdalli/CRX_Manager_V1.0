import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import NumberBox from './NumberBox';

function Line() {
  const [value, setValue] = useState(5);
  const [product, setProduct] = useState('a');
  return (
    <>
      <NumberBox key={product} aria-label="Qty" value={value} onText={(text) => setValue(Math.round(Number(text) * 100) / 100)} />
      <output>{value}</output>
      <button onClick={() => setValue(7)}>Reset</button>
      <button onClick={() => setProduct('b')}>Change product</button>
    </>
  );
}
const box = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Qty' });
const type = (value: string) => fireEvent.change(box(), { target: { value } });

describe('NumberBox', () => {
  it('keeps the typed text while the number behind it settles, and shows the settled number on leaving', () => {
    render(<Line />);
    type('1.999');
    type('1.9999');
    expect(box().value).toBe('1.9999');
    expect(screen.getByRole('status')).toHaveTextContent('2');
    fireEvent.blur(box());
    expect(box().value).toBe('2');
  });

  it('drops the typed text when the number changes from outside, also after a key that changed nothing', () => {
    render(<Line />);
    type('5.0');
    type('5.00');
    fireEvent.click(screen.getByText('Reset'));
    expect(box().value).toBe('7');
  });

  it('never carries typed text to another product', () => {
    render(<Line />);
    type('1.9999');
    fireEvent.click(screen.getByText('Change product'));
    expect(box().value).toBe('2');
  });

  it('keeps the last good number while the text is not a number yet ("1e")', () => {
    render(<Line />);
    type('12');
    Object.defineProperty(box(), 'validity', { configurable: true, value: { badInput: true } });
    type('');
    expect(screen.getByRole('status')).toHaveTextContent('12');
    fireEvent.blur(box());
    expect(box().value).toBe('12');
  });
});
