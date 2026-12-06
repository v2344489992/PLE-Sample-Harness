import { Download, Menu, X } from 'lucide-react';
import { useState } from 'react';
import { WorkbenchView } from '../types/ple';

interface TopHeaderProps {
  activeView: WorkbenchView;
  onSelectView: (view: WorkbenchView) => void;
  onExportBundle: () => void;
  isExporting: boolean;
  activeProcessLabel?: string | null;
  onJumpToActiveProcess?: () => void;
}

const NAV_ITEMS: Array<{ id: WorkbenchView; label: string }> = [
  { id: 'configurator', label: 'Setup' },
  { id: 'explorer', label: 'Files' },
  { id: 'dev-lab', label: 'Evaluate' },
  { id: 'runbook', label: 'Runbook' },
  { id: 'writeup', label: 'Writeup' },
];

export function TopHeader({
  activeView,
  onSelectView,
  onExportBundle,
  isExporting,
  activeProcessLabel,
  onJumpToActiveProcess,
}: TopHeaderProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <header className="sticky top-0 z-30 bg-black/95 backdrop-blur-sm border-b border-neutral-800">
      <div className="max-w-6xl mx-auto h-14 px-4 lg:px-8 flex items-center justify-between gap-8">
        {/* Zone 1: Brand */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen((o) => !o)}
            aria-label="Toggle navigation menu"
            className="md:hidden p-2 -ml-2 text-neutral-300 hover:text-white rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={() => {
              onSelectView('configurator');
              setMobileMenuOpen(false);
            }}
            className="font-display text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0 hover:text-neutral-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded"
          >
            PLE Workbench
          </button>
        </div>

        {/* Zone 2: Clean single-line navigation */}
        <nav aria-label="Primary workbench views" className="hidden md:flex items-center gap-7">
          {NAV_ITEMS.map((item) => {
            const isActive = activeView === item.id;
            const hasRunningEval = item.id === 'dev-lab' && Boolean(activeProcessLabel);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (hasRunningEval && onJumpToActiveProcess && activeView !== 'dev-lab') {
                    onJumpToActiveProcess();
                  } else {
                    onSelectView(item.id);
                  }
                }}
                className={`relative py-4 text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded ${
                  isActive ? 'text-white' : 'text-neutral-400 hover:text-white'
                }`}
                title={hasRunningEval ? activeProcessLabel || undefined : undefined}
              >
                <span>{item.label}</span>
                {hasRunningEval && (
                  <span className="ml-1.5 text-[11px] font-mono text-neutral-300">
                    (Running)
                  </span>
                )}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-white"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onExportBundle}
            disabled={isExporting}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-black bg-white hover:bg-neutral-200 active:bg-neutral-300 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{isExporting ? 'Bundling...' : 'Export Bundle'}</span>
          </button>
        </div>
      </div>

      {/* Responsive mobile nav */}
      {mobileMenuOpen && (
        <nav
          aria-label="Mobile navigation"
          className="md:hidden border-t border-neutral-800 bg-neutral-950 px-4 py-2 flex flex-wrap gap-1"
        >
          {NAV_ITEMS.map((item) => {
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onSelectView(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`px-3 py-1.5 rounded text-xs font-medium whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'bg-white text-black font-semibold'
                    : 'text-neutral-300 hover:text-white hover:bg-neutral-900'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      )}
    </header>
  );
}
