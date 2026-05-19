"use client";

import { usePathname } from "next/navigation";
import type { CSSProperties, ReactNode } from "react";

export function NavLink({ href, children, style }: { href: string; children: ReactNode; style?: CSSProperties }) {
  const pathname = usePathname() ?? "/";
  const isActive = href === "/"
    ? pathname === "/"
    : pathname === href || pathname.startsWith(href + "/");
  return (
    <a href={href} className={isActive ? "active" : undefined} style={style}>
      {children}
    </a>
  );
}
