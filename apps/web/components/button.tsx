import type { ButtonHTMLAttributes } from 'react';

const variants = {
  plain: 'border-zinc-600 text-zinc-100 enabled:hover:border-zinc-400 enabled:hover:bg-zinc-800',
  primary: 'border-emerald-400 bg-emerald-400 text-zinc-950 enabled:hover:bg-emerald-300',
  danger: 'border-red-400/70 text-red-200 enabled:hover:bg-red-950',
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof variants;
}

export function Button({ variant = 'plain', ...props }: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      className={`rounded-md border px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${variants[variant]}`}
    />
  );
}
