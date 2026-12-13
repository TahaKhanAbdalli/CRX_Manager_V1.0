import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
  showChevron?: boolean;
  children: ReactNode;
}

const variantClasses: Record<Variant, string> = {
  primary:
    'bg-crx-green text-white hover:bg-crx-green-hover active:bg-crx-green-hover shadow-sm',
  secondary:
    'bg-white text-nav-dark border border-gray-300 hover:bg-gray-50 active:bg-gray-100',
  ghost:
    'text-secondary hover:bg-gray-100 active:bg-gray-200',
  danger:
    'bg-red-600 text-white hover:bg-red-700 active:bg-red-800 shadow-sm',
};

// Touch targets (docs/workflows/UI_PATTERNS.md, Controls and feedback): 44px below 768px and 40px above for the full-size
// buttons. sm stays compact for dense desktop rows, like Dropdown size sm; on phone screens .phone-touch lifts it to 44px.
const sizeClasses: Record<Size, string> = {
  sm: 'px-3 py-1.5 text-sm gap-1.5',
  md: 'px-4 py-2 text-sm gap-2 min-h-11 md:min-h-10',
  lg: 'px-5 py-2.5 text-base gap-2 min-h-11',
};

const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'primary',
      size = 'md',
      loading = false,
      icon,
      showChevron = false,
      children,
      className = '',
      disabled,
      // A plain button by default: inside a form (or a dialog rendered in one) it must not submit unless asked to.
      type = 'button',
      ...props
    },
    ref
  ) => {
    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        className={`
          inline-flex items-center justify-center font-medium rounded-lg
          transition-all duration-150 ease-in-out
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green focus-visible:ring-offset-2
          disabled:opacity-50 disabled:cursor-not-allowed
          ${variantClasses[variant]}
          ${sizeClasses[size]}
          ${className}
        `}
        {...props}
      >
        {loading && <Loader2 className="w-4 h-4 animate-spin" />}
        {!loading && icon}
        <span>{children}</span>
        {showChevron && !loading && <ChevronRight className="w-4 h-4" />}
      </button>
    );
  }
);

Button.displayName = 'Button';
export default Button;
