import { useEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  hint: string;
  onSelect: () => void;
}

// Left slide-out drawer for the landing screen's secondary tools. Stays mounted
// so open/close can animate; the tools' own full-screen overlays sit above it (z-50).
export default function MenuDrawer({ open, onClose, items }: { open: boolean; onClose: () => void; items: MenuItem[] }) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    // visibility flips after the slide-out finishes so closed items leave the tab order.
    <div className={`fixed inset-0 z-40 transition-[visibility] ${open ? "visible" : "invisible delay-200"}`} aria-hidden={!open}>
      <div
        className={`absolute inset-0 bg-black/60 transition-opacity duration-200 ${open ? "opacity-100" : "opacity-0"}`}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        tabIndex={-1}
        className={`absolute inset-y-0 left-0 flex w-[78%] max-w-[320px] flex-col bg-ink-900 shadow-[inset_-1px_0_0_rgba(255,255,255,.07),24px_0_60px_-20px_rgba(0,0,0,.9)] outline-none transition-transform duration-200 ease-out ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
        style={{ paddingTop: "max(20px, env(safe-area-inset-top))", paddingBottom: "max(20px, env(safe-area-inset-bottom))" }}
      >
        <div className="flex items-center justify-between px-5 pb-4">
          <span className="font-mono text-[10px] tracking-[.2em] text-white/40">MENU</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="-mr-2 flex h-10 w-10 items-center justify-center rounded-full text-white/70 active:bg-white/10"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M4 4l10 10M14 4L4 14" />
            </svg>
          </button>
        </div>
        <nav className="flex flex-col gap-1 px-3">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                onClose();
                item.onSelect();
              }}
              className="flex min-h-[56px] flex-col items-start justify-center rounded-[12px] px-3 text-left active:bg-white/[.06]"
            >
              <span className="text-[15px] font-medium text-white">{item.label}</span>
              <span className="text-[12px] text-white/45">{item.hint}</span>
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}
