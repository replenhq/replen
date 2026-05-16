"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

export function NavLink({ href, children }: { href: string; children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const isActive = href === "/"
    ? pathname === "/"
    : pathname === href || pathname.startsWith(href + "/");
  return (
    <a href={href} className={isActive ? "active" : undefined}>
      {children}
    </a>
  );
}
