"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";

export function ConfirmButton({
  message,
  children,
  ...rest
}: { message: string; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...rest}
      onClick={(e) => {
        if (!window.confirm(message)) e.preventDefault();
      }}
    >
      {children}
    </button>
  );
}
