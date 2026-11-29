import { Download, Menu } from 'lucide-react';
import { WorkbenchView } from '../types/ple';

interface TopHeaderProps {
  activeView: WorkbenchView;
  onSelectView: (view: WorkbenchView) => void;
  onExportBundle: () => void;
  isExporting: boolean;
  onToggleMobileSidebar: () => void;
}

const NAV_ITEMS: Array<{ id: WorkbenchView; label: string }> = [
  { id: 'configurator', label: 'Configurator' },
  { id: 'explorer', label: 'Repo Explorer' },
  { id: 'runbook', label: 'Runbook' },
  { id: 'dev-lab', label: 'Dev & Eval Lab' },
  { id: 'writeup', label: 'Stage 1 Writeup' },
];

export function TopHeader({
  activeView,
  onSelectView,
  onExportBundle,
  isExporting,
  onToggleMobileSidebar,
}: TopHeaderProps) {
  return (
    <header className="sticky top-0 z-30 h-14 bg-[#0B111E]/95 backdrop-blur-sm border-b border-slate-800/80 px-4 lg:px-6 flex items-center justify-between gap-8">
      {/* Zone 1: Single-element brand wordmark */}
      <div className="flex items-center gap-3 shrink-0">
        <button
          type="button"
          onClick={onToggleMobileSidebar}
          aria-label="Toggle configuration sidebar"
          className="lg:hidden p-2 -ml-2 text-slate-300 hover:text-white rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
        >
          <Menu className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => onSelectView('configurator')}
          className="font-display text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0 hover:text-amber-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 rounded"
        >
          PLE Submission Workbench
        </button>
      </div>

      {/* Zone 2: Single-line navigation links */}
      <nav aria-label="Primary workbench views" className="hidden md:flex items-center gap-7">
        {NAV_ITEMS.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectView(item.id)}
              className={`relative py-4 text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 rounded ${
                isActive ? 'text-amber-400' : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {item.label}
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 bottom-0 h-0.5 bg-amber-500"
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Zone 3: Single primary action button */}
      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onExportBundle}
          disabled={isExporting}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-500 hover:bg-amber-400 active:bg-amber-600 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0B111E]"
        >
          <Download className="w-3.5 h-3.5" />
          <span>{isExporting ? 'Bundling...' : 'Export Bundle'}</span>
        </button>
      </div>
    </header>
  );
}
