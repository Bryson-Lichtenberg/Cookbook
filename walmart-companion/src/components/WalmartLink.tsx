import type { MouseEvent, ReactNode } from 'react';
import { openInWalmartTab, WALMART_TAB_NAME, type NavMode } from '../lib/walmartNav.ts';

type WalmartLinkProps = {
  href: string;
  mode: NavMode;
  className?: string;
  children: ReactNode;
  onOpen?: () => void;
};

export function WalmartLink({ href, mode, className, children, onOpen }: WalmartLinkProps) {
  if (mode === 'new-tab') {
    return (
      <a
        className={className}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => onOpen?.()}
      >
        {children}
      </a>
    );
  }

  if (mode === 'same-tab') {
    return (
      <a className={className} href={href} onClick={() => onOpen?.()}>
        {children}
      </a>
    );
  }

  return (
    <a
      className={className}
      href={href}
      target={WALMART_TAB_NAME}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        onOpen?.();
        event.preventDefault();
        openInWalmartTab(href);
      }}
    >
      {children}
    </a>
  );
}
