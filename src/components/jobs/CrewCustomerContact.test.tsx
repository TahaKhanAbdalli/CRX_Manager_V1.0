import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CrewCustomerContact from './CrewCustomerContact';

// Columns the customers_crew view has (supabase/migrations/20270417190000_crew_customer_columns.sql); anything else is refused with 42703.
const VIEW_COLUMNS = ['id', 'farm_name', 'account_number', 'phone', 'contact_name', 'shipping_address', 'is_active'];

const source = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

describe('CrewCustomerContact', () => {
  it('shows the contact name, phone and shipping address', () => {
    render(<CrewCustomerContact customer={{ contact_name: 'Pat Miller', phone: '(515) 555-0100', shipping_address: '12 County Rd 4\nAmes, IA' }} />);
    expect(screen.getByText('Pat Miller')).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe('tel:5155550100');
    expect(screen.getByText(/12 County Rd 4/)).toBeTruthy();
  });

  it('keeps an extension out of the dialed number', () => {
    render(<CrewCustomerContact customer={{ phone: '+1 (555) 123-4567 ext. 89' }} />);
    expect(screen.getByRole('link').getAttribute('href')).toBe('tel:+15551234567,89');
  });

  it('leaves blank fields out and never prints null', () => {
    const { container } = render(<CrewCustomerContact customer={{ contact_name: '  ', phone: null, shipping_address: 'Farm Lane' }} />);
    expect(container.textContent).toContain('Farm Lane');
    expect(container.textContent).not.toMatch(/null|undefined/);
    expect(container.querySelectorAll('p')).toHaveLength(1);
  });

  it('renders nothing when there is nothing to show', () => {
    const { container } = render(<CrewCustomerContact customer={{ contact_name: null, phone: '', shipping_address: undefined }} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('crew customer selects', () => {
  it('JobDetail crew select asks for contact name and shipping address and only view columns', () => {
    const line = source('src/pages/JobDetail.tsx').match(/const CREW_JOB_CUSTOMER_COLUMNS = '([^']+)'/);
    expect(line).not.toBeNull();
    const columns = line![1].split(',').map((c) => c.trim());
    expect(columns).toEqual(expect.arrayContaining(['contact_name', 'shipping_address']));
    for (const column of columns) expect(VIEW_COLUMNS).toContain(column);
  });

  it('FieldView job detail embeds contact name and shipping address, only view columns on the crew side', () => {
    const src = source('src/pages/FieldView.tsx');
    const embed = src.match(/from\('jobs_crew'\)\.select\('customer:customers_crew\(([^)]+)\)'\)/);
    expect(embed).not.toBeNull();
    const columns = embed![1].split(',').map((c) => c.trim());
    expect(columns).toEqual(expect.arrayContaining(['contact_name', 'shipping_address']));
    for (const column of columns) expect(VIEW_COLUMNS).toContain(column);
  });
});
