"use client";
import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

// A submit button that responds as soon as it is pressed. In a form with
// several buttons, only the pressed one shows the pending label.
export function Submit({
  children,
  pending: label,
  name,
  value,
  className,
  title,
}: {
  children: ReactNode;
  pending: ReactNode;
  name?: string;
  value?: string;
  className?: string;
  title?: string;
}) {
  const { pending, data } = useFormStatus();
  const pressed = pending && (!name || data?.get(name) === value);
  return (
    <button
      name={name}
      value={value}
      className={className}
      title={title}
      disabled={pending}
      aria-busy={pressed || undefined}
    >
      {pressed ? label : children}
    </button>
  );
}
